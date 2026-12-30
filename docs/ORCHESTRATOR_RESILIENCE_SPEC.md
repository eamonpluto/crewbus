# Orchestrator Resilience Specification

Status: proposed implementation spec (v1 design, pre-implementation)
Related: [ORCHESTRATOR_RESILIENCE_TASKS.md](ORCHESTRATOR_RESILIENCE_TASKS.md),
[ARCHITECTURE.md](ARCHITECTURE.md), [DELIVERY.md](DELIVERY.md),
[HA.md](HA.md), [LONG_RUNS.md](LONG_RUNS.md), [ISOLATION.md](ISOLATION.md)

---

## 1. Problem statement

`crewbus` already persists the board, credentials, messages, checkpoints,
session ids, model/reasoning selections, and pool state. It also launches
processes detached, so closing a terminal does not stop them, and it detects
post-reboot pid reuse before acting on a recorded pid.

The **orchestrator process itself is not resilient**, however:

- Its monitoring loop is prompt-driven. If the LLM stops polling, wedges,
  loses its harness, or exits without finishing its crew, nothing detects it.
- If it exits, crashes, or the machine reboots, no watchdog restarts it.
  A later `spawn` can provision a fresh orchestrator, and `spawn --count 0`
  revives one manually, but recovery is operator-initiated and loses the
  prior session.
- `spawnedLifetime: "persistent"` only means "not budget-reaped". It does
  not imply supervision, autostart, or restart.
- `provisionOrchestrator` is check-then-boot without a single-flight lock;
  concurrent boot paths can race.
- Worker monitoring/respawn is done by the orchestrator LLM or by the
  foreground `pool` loop (120-second window). Neither is a background
  daemon.
- A provider quota/rate-limit exit is indistinguishable from an ordinary
  crash. `pool` replaces every dead worker until the queue is exhausted,
  and the supervisor proposed here would burn lane respawn attempts
  respawning into an exhausted 5-hour/weekly subscription window or an
  API quota. Other provider errors (bad credentials, removed models,
  provider outages) are likewise treated as generic crashes.
- `serve`/`web` ensure the orchestrator identity exists; they do not keep
  an orchestrator process alive.
- Relay high availability replicates board state. It does not keep an
  orchestrator or its workers running.

The goal is a board-level control plane that **recovers autonomously from
worker/orchestrator crashes, supervisor crashes, and a full host reboot**,
while preserving CrewBus's local-first, zero-dependency, cross-platform
model.

## 2. Goals and non-goals

### Goals

1. **Separate deterministic liveness from LLM judgement.** A small Node
   supervisor owns process liveness, restart policy, and durable state. The
   LLM orchestrator owns triage, approvals, verification, and reporting.
2. **Automatic recovery on the host.** Restart dead workers and the
   orchestrator with bounded backoff, preserving harness sessions where
   possible and rehydrating from board state where not.
3. **Survive a full reboot.** Install as a per-board native OS service that
   starts at boot/login, proves old pids are dead (including boot-id and
   start-time checks), and reconciles persisted desired state.
4. **Support Linux, macOS, and Windows** using only Node >= 18 and native OS
   service facilities: systemd, launchd, Windows Task Scheduler.
5. **Be safe to run concurrently.** Single active supervisor per board via
   an atomic lease; shared per-lane locks between CLI boot paths and the
   supervisor; idempotent launch intents.
6. **Never resurrect intentionally terminal work.** Dead workers are
   restarted only when unfinished; completed, stopped, explicitly killed,
   budget-exhausted, or capped lanes stay down.
7. **Preserve existing behavior when no supervisor is running.** Existing
   spawn/launch/respawn/pool flows continue to work; manifests are inert
   without a supervisor.
8. **Keep secrets out of durable control state.** Manifests store launch
   policy and env-name allowlists, never credential values.
9. **Be observable and auditable.** `supervisor status --json` exposes
   crews, lanes, attempts, backoff, and errors; state changes are journaled
   and control actions appear in the board audit chain.
10. **Respect provider limits without spin.** Normalize terminal provider
    failures, defer launches sharing a provider/account scope until the
    reported reset (or a bounded opaque backoff), and stop autonomous
    retries after repeated quota blocks instead of burning crash caps in a
    tight loop.
11. **Classify other provider failures safely.** Permanent quota/credit,
    auth, and configuration failures go to `needs_attention`; transient
    provider failures use bounded crash backoff. Uncertain evidence keeps
    the existing crash path and is never guessed into a long pause.

### Non-goals / honest limits

- A running process cannot survive a reboot. "Survive reboot" means
  **auto-start + state reconstruction + relaunch**, not continued memory.
- Exactly-once external side effects are impossible. Respawned workers must
  use checkpoints and idempotent actions; the supervisor bounds retries,
  not duplicate side effects.
- The LLM orchestrator can be restarted, not made infallible. A live but
  semantically stuck model is not automatically killed in v1 unless an
  explicit stall policy is enabled.
- Antigravity and Cursor have no reliable session resume. They are recovered
  fresh with the original mission and board checkpoints.
- Credentials are not copied into manifests or service definitions. The
  service account must have harness credentials available through its
  environment or an operator-supplied `--env-file`.
- v1 is single-host/single-active-supervisor. Cross-host failover is a
  separately gated Phase 4 using synced manifests and fencing; live process
  migration is never possible.
- No Kubernetes/container scheduler integration.
- v1 is **failure-driven, not a usage dashboard**. It does not read harness
  credential stores or poll provider usage/billing APIs (the approach T3
  Code uses for its usage view). Those probes need vendor-specific auth
  handling and expand the credential/security surface; v1 leaves a narrow
  extension point only. Classification is limited to terminal evidence
  emitted by the running harness; a harness that exits silently or changes
  its error format falls back to ordinary bounded crash recovery.
- Provider scope is a local provider bucket (optionally partitioned by an
  explicit non-secret account label), not a discovered billing account.
  Two profiles under the same provider pause together unless labeled
  separately. Pauses are host-local and not synced, so another host may
  discover the same exhausted account once on its own.
- A reset time is a provider claim, verified only by the next attempt.
  CrewBus never trusts it indefinitely: repeated quota failures without a
  healthy run stop at `maxQuotaFailures`. Live workers are not killed just
  because another lane observed a quota error.

## 3. Architecture

```
OS service manager (systemd / launchd / Task Scheduler)
  └─ crewbus supervisor run --board <board>
       ├─ lease/fencing + leader loop
       ├─ durable manifests + local runtime state
       ├─ deterministic reconciler (classify -> plan -> act)
       ├─ provider-failure classifier + shared provider-limit pauses
       ├─ run journal + audit chain
       └─ shared process launcher (same boot/respawn code as CLI)
            ├─ LLM orchestrator lane (board singleton, managed)
            └─ worker lanes (managed crews / delegated pools)
```

**Responsibility split**

| Concern | Owner |
|---|---|
| Process alive? stale pid? boot id? | supervisor |
| Restart/backoff/attempt caps | supervisor |
| Provider failure class, reset waiting, shared provider pauses | pure classifier + supervisor; same pause store checked by CLI/pool launches |
| Session resume / fresh rehydration | supervisor + shared boot helpers |
| Durable crew desired state | manifest (written by spawn/launch/pool/orchestrator/operator) |
| Triage, approvals, verification, aggregate | LLM orchestrator |
| Message delivery, board history | existing CrewBus board |
| OS start-at-boot/crash restart | systemd / launchd / Task Scheduler |

A managed orchestration creates a **crew manifest** describing what should
exist. The supervisor observes the board and runtime, computes a transition
plan, and executes it through the same launch primitives as the CLI.
The LLM is told that a deterministic supervisor owns process liveness and
must mark each crew complete before exiting.

## 4. Durable state model

### 4.1 Board layout additions

```
.crewbus/
├── crews/
│   └── <crewId>.json              # durable desired state (no secrets)
├── supervisor/                    # LOCAL ONLY, never synced/exported
│   ├── lease/                     # atomic lock directory + owner.json
│   ├── runtime/
│   │   ├── <crewId>.json          # per-lane runtime/attempts (local)
│   │   └── orchestrator.json      # board-level orchestrator runtime
│   ├── runs/
│   │   └── <runId>.json           # launch intent/result journal entries
│   ├── provider-limits.json       # shared provider/account pauses (locally readable by CLI/pool)
│   ├── service.json               # installed OS service metadata
│   └── journal.jsonl              # bounded decision/action log (rotated)
└── logs/
    └── ...                        # existing launch logs, supervisor actions
```

Existing state keeps its roles:

- `agents/<name>.json`: live pid/start metadata, token hash, ownership.
  Add `crewId`, `runId`, `hostId`, `bootId` when launched by a managed path.
- `worker-sessions/<name>.json`: harness session-id capture cache and last
  launch snapshot. Add `crewId`, `runId`, `hostId`, `quotaScope`; keep local
  (harness session stores are host-local).
- `pool-state/*.json`: retained for compatibility; mirrored for
  supervisor-managed pools.
- `.crewbus/supervisor/provider-limits.json`: local shared provider/account
  pause state (section 6.4). It is read by the supervisor, CLI launch gates,
  and legacy foreground pool so they cannot race around an active pause. It
  is never synced, exported, or included in backups, and contains only
  sanitized failure evidence, no raw provider transcripts or credentials.
- `.crewbus/crews/` is durable board state and should be included in board
  export/import. It is local-only in v1; Phase 4 adds sync with a
  capability flag. Provider pauses stay local even in Phase 4.

### 4.2 Crew manifest (`crews/<crewId>.json`)

Manifests contain desired state and enough launch configuration to
reconstruct a lane. They contain **no tokens, env values, or secrets**.
Board-local paths are stored relative to the board root; `cwd` is absolute.

```json
{
  "version": 1,
  "id": "crew-20261230-...-abcd1234",
  "kind": "crew",
  "state": "active",
  "createdAt": "2026-12-30T00:00:00.000Z",
  "updatedAt": "2026-12-30T00:00:00.000Z",
  "createdBy": "orchestrator",
  "cwd": "/abs/project",
  "mission": {
    "subject": "harden parser",
    "body": "original brief text",
    "rev": "abc1234"
  },
  "policy": {
    "managed": true,
    "autoRespawn": true,
    "maxLaneRespawns": 3,
    "maxTotalRespawns": 24,
    "backoffMs": [5000, 30000, 120000],
    "healthyResetMs": 300000,
    "orchestratorMaxRestarts": 5,
    "orchestratorBackoffMs": [2000, 10000, 30000, 60000, 120000],
    "resumeSession": true,
    "freshFallback": true,
    "respectProviderLimits": true,
    "quotaAutoResume": true,
    "maxQuotaWaitMs": 604800000,
    "maxQuotaFailures": 4,
    "quotaOpaqueBackoffMs": [120000, 300000, 900000],
    "quotaResumeJitterMs": 60000,
    "quotaResetGraceMs": 30000
  },
  "orchestrator": {
    "harness": "opencode",
    "model": "provider/model",
    "reasoning": "high",
    "quotaScope": "provider-name",
    "auto": false,
    "budgetTokens": 400000,
    "budgetMinutes": 120
  },
  "workers": [
    {
      "name": "w1",
      "briefId": "msg-...",
      "desired": "running",
      "harness": "claude",
      "model": "provider/model",
      "reasoning": "high",
      "quotaScope": "anthropic",
      "auto": false,
      "maxTurns": 50,
      "allowTools": "Read,Grep",
      "cwd": "/abs/project/worktree",
      "worktree": "/abs/project/worktree",
      "branch": "crew/w1",
      "lifetime": "oneshot",
      "budgetTokens": 100000,
      "budgetMinutes": 30,
      "deadlineAt": "2026-12-30T02:00:00.000Z",
      "keepEnv": false,
      "allowEnv": ["DEEPSEEK_API_KEY"],
      "promptPath": "logs/w1-....prompt.md",
      "originalLogPath": "logs/w1-....log"
    }
  ],
  "resolution": null,
  "v": 1,
  "hlc": { "wall": 0, "counter": 0, "node": "..." }
}
```

Manifest semantics:

- `state`: `active | completed | failed | stopped | needs_attention`.
- `kind`:
  - `crew` — fixed worker set with a board orchestrator (normal spawn/launch).
  - `orchestrator` — orchestrator revive lane with no workers (`spawn --count 0`).
  - `pool` — queue-driven worker set with `pool.size`; optional orchestrator.
  - `ad-hoc` — worker-only launch with no orchestrator; `policy.managed`
    defaults to `false` (for example remote `/api/spawn`). Can be adopted
    explicitly.
- `workers[].desired`: `queued` (pool only), `running`, `completed`, or
  `stopped`. Only an operator/orchestrator command changes desired state;
  automatic reply/completion is recorded in runtime.
- `orchestrator` may be `null` for pool/ad-hoc manifests.
- `quotaScope` is optional on orchestrator and worker specs. It is a
  non-secret local pause-bucket label (for example `anthropic` or
  `anthropic-work`), not a credential. When absent it is derived from the
  harness and model provider: claude→anthropic, codex→openai, grok→xai,
  antigravity→google, cursor→cursor, qwen→qwen, deepseek→deepseek; for
  model-agnostic harnesses use the model's `provider/…` prefix when
  present, else `harness:<driver>`. An explicit label lets an operator
  separate two accounts under the same provider without CrewBus reading
  credentials. It is copied into launch snapshots so legacy/CLI respawns
  resolve to the same scope.
- `resolution`: `{ at, by, reason, summary? }` when a manifest leaves
  `active`.
- Unknown fields are preserved; invalid manifests are quarantined
  (renamed `.corrupt-<stamp>`) and reported, never silently deleted.

### 4.3 Local runtime state

`supervisor/runtime/<crewId>.json` (and `orchestrator.json` for the
board-level lane):

```json
{
  "version": 1,
  "crewId": "crew-...",
  "lanes": {
    "w1": {
      "phase": "running",
      "runId": "run-...",
      "pid": 12345,
      "hostId": "host-uuid",
      "bootId": "os-boot-id",
      "startedAt": "2026-12-30T00:00:01.000Z",
      "attempts": 1,
      "respawns": 1,
      "lastError": null,
      "failureClass": null,
      "nextAttemptAt": null,
      "quotaScope": "anthropic",
      "quotaFailures": 0,
      "quotaBlockedUntil": null,
      "healthySince": "2026-12-30T00:00:01.000Z",
      "sessionId": "ses-...",
      "completedAt": null,
      "reason": null
    }
  },
  "updatedAt": "..."
}
```

Phases: `pending | launching | running | exited | quota_blocked |
completed | stopped | exhausted | needs_attention | uncertain`.
`quota_blocked` is a deferred, non-terminal wait on a provider limit (known
reset or bounded opaque retry); `needs_attention` is sticky and requires an
operator. Quota failures have their own `quotaFailures` counter and never
increment crash `respawns`/`attempts` policy counters. A healthy run of
`healthyResetMs` resets both consecutive crash counters and `quotaFailures`.
`attempts` remains the audit count of launches, not the crash-cap counter.

- `hostId` is a persistent random installation id
  (`~/.crewbus/host-id`, overridable by `CREWBUS_HOST_ID` for tests). It
  distinguishes this installation across hosts and survives reboot.
- `bootId` is an OS boot identifier where detectable (Linux
  `/proc/sys/kernel/random/boot_id`; macOS boot time from `sysctl
  kern.boottime`; Windows `Win32_OperatingSystem.LastBootUpTime`; cached).
  If a recorded `bootId` differs from the current one, the lane is dead
  even if the same pid is alive — never kill that pid.
- Runtime attempts/backoff live locally and are not synced. Runtime is
  rebuildable from manifests + agents + worker-sessions + board replies,
  with attempts defaulting to 0 if lost.

### 4.4 Run journal (`supervisor/runs/<runId>.json`)

Every launch attempt records:

```json
{
  "runId": "run-...",
  "crewId": "crew-...",
  "lane": "w1",
  "kind": "worker | orchestrator | pool-worker",
  "attempt": 1,
  "phase": "intent | spawned | failed | uncertain",
  "requestedAt": "...",
  "completedAt": "...",
  "pid": 12345,
  "hostId": "...",
  "error": null,
  "failureClass": null,
  "providerScope": "anthropic",
  "resetAt": null,
  "promptPath": "logs/...",
  "logPath": "logs/..."
}
```

- Write `intent` before calling the launcher; write `spawned` with pid
  immediately after.
- A crash between those writes leaves `intent`; on restart the supervisor
  enters a short grace check (`uncertain`) and looks for evidence in agent
  record, worker-session, log header (`runId`), and (where possible) process
  table. It never relaunches blindly in the same tick. If no evidence is
  found after the grace window, it may retry with a new `runId` and records
  the uncertainty in the journal. This narrow duplicate window is inherent
  without an OS-level job supervisor; bounded launches and unique run
  markers keep it observable.
- The child environment receives `CREWBUS_CREW_ID` and `CREWBUS_RUN_ID`
  (besides existing `CREWBUS_DIR` / `CREWBUS_AGENT`). Log headers include
  `runId`.

## 5. Supervisor lease and concurrency

### 5.1 Lease algorithm

- Lock directory: `.crewbus/supervisor/lease/`, created atomically with
  `mkdir`. Owner metadata lives in `owner.json`.
- Contents: `{ ownerId, pid, hostId, bootId, pidStartTime, epoch,
  acquiredAt, renewedAt, expiresAt }`.
- Defaults: TTL 15 s, renew every 5 s while the supervisor loop runs.
- Acquisition:
  1. Try `mkdir(lease)`. On success write `owner.json`.
  2. On `EEXIST`, read owner. If expired (TTL) or same host with dead pid /
     mismatched process identity, atomically rename `lease` to
     `lease.stale-<random>`, delete it, and retry acquisition. `rename` is
     atomic: only one contender wins the steal.
  3. New `epoch = previousEpoch + 1` (persisted in the acquired owner doc).
- Renewal updates `owner.json` atomically. The leader checks owner id/epoch
  before every mutating action; if it lost the lease, it stops mutating
  immediately and drops to follower mode.
- `supervisor run` is a **follower** when another live lease exists: it
  logs once, polls until the lease is free, then takes over. `--once`
  fails with a clear message if another leader is active.
- Per-crew and per-lane locks (atomic lock directories under
  `.crewbus/locks/`) guard read-modify-write of manifests and every
  boot/respawn action, so CLI commands and the supervisor cannot launch the
  same lane concurrently. Existing pool locking can migrate to the same
  utility. A short per-provider-scope lock `.crewbus/locks/provider-<hash>`
  serializes max-merge updates to `provider-limits.json`; launch paths take
  the lane lock first and then read the pause state, never holding both
  locks in reverse order, so a quota update and a launch cannot deadlock.
  At worst a launch already inside the lane lock proceeds one tick before
  seeing a concurrent pause; the next observation applies it, so this
  cannot create an unbounded respawn loop.

### 5.2 Why this is safe enough locally

On one host, the OS service manager normally guarantees one supervisor per
board, and the atomic lease covers manual/duplicate starts. The supervisor
is the only writer of runtime state. Manifests are updated under per-crew
locks. `respawn`/`spawn-kill`/`supervisor complete/stop/resume` all take the
same lane/crew lock. Across hosts, the lease is only local; Phase 4 adds an
external fence before cross-host leadership.

## 6. Lifecycle classification

The reconciler is **level-triggered**: every tick observes current state and
computes desired actions; it does not depend on in-memory events from the
previous tick. A supervisor restart therefore resumes correctly.

### 6.1 Worker lanes

Observation inputs: `agents/<name>.json`, `worker-sessions/<name>.json`,
runtime, launch journal, run log evidence, shared provider pauses, board
replies (`workerStatus` reply detection), budget/deadline data.

Precedence is fixed: terminal intent/reply/budget first, then process
liveness, and only for a dead lane with no reply is its own run log
classified. A live process is never classified or killed from log text,
even if its log contains a quota error. A lane waiting in `quota_blocked`
that passes its budget/deadline becomes `exhausted`; the wall-clock budget
is not frozen during a provider pause.

| Observation | Classification | Action |
|---|---|---|
| Manifest/crew `stopped|completed|failed` or lane `desired=stopped|completed` | terminal | no restart; live process left alone for completed, stopped per command policy |
| Non-checkpoint reply to the lane brief and `lifetime=oneshot` | `completed` | no restart |
| Non-checkpoint reply and `lifetime=persistent` | still running | keep supervising; explicit stop/resolution only |
| Budget/deadline exceeded | `exhausted` | no restart; record reason; needs attention if live |
| Pid alive, identity matches, bootId matches | `running` | none; an active pause does not kill it |
| Pid alive but bootId differs or start time proves recycled | `exited` (stale) | never kill; treat as dead |
| Dead, no reply, terminal log classifies `usage_limit` with usable future reset | `quota_blocked` | extend shared scope pause; retry after reset+grace+jitter; does not consume crash caps (6.4) |
| Dead, no reply, `usage_limit` without usable reset/expired/invalid | `quota_blocked` | bounded opaque backoff [2m, 5m, 15m]; after `maxQuotaFailures` becomes `needs_attention` |
| Dead, no reply, hard `quota_exhausted` or reset beyond `maxQuotaWaitMs` | `needs_attention` | shared scope manual block; no automatic retry (6.4) |
| Dead, no reply, permanent `auth_error`/`configuration_error`/`session_error` | `needs_attention` | no automatic retry; show class and `--fresh` hint where applicable |
| Dead, no reply, `provider_transient` | `exited` (provider) | existing bounded crash backoff/cap; class shown in status |
| Dead, no reply, unclassified | `exited` | respawn if policy/attempts/backoff allow (existing crash behavior) |
| Dead after `maxLaneRespawns` or `maxTotalRespawns` | `exhausted` | stop automatic restarts; `supervisor status` shows `needs_attention` |
| Launch failed repeatedly | `needs_attention` | backoff until cap; show last error |
| Unresolved launch intent | `uncertain` | grace check, then retry or flag |

- A worker that is alive after its harness session ends may linger briefly
  (Windows `cmd.exe` wrappers can trail ~60 s). Liveness is process
  identity, not log silence. Log idle time is reported as a warning only;
  v1 does not auto-kill quiet live processes.
- Terminal states are sticky in runtime. A later manual `respawn` or
  `supervisor resume` clears the lane's stop/attempt state per command
  semantics. A provider pause is not a lane terminal state: `resume` re-arms
  a crew, but the shared provider pause must still have expired or be
  cleared with `supervisor clear-limit --scope <key>` before a launch.
- Provider-failure counters are separate from crash counters. An ordinary
  crash increments `respawns`/`attempts` as before; a classified quota
  failure increments only `quotaFailures` and schedules through 6.4. Auth,
  configuration, session, and hard-quota failures make the lane sticky
  `needs_attention` without burning retry budget; provider-transient
  failures remain on the bounded crash path.

### 6.2 Board-level orchestrator lane

There is one global `orchestrator` lane per board, matching the existing
identity model. It is needed while any active managed manifest has an
`orchestrator` spec. Multiple crews share it.

Desired running when:

- at least one active manifest with `policy.managed` has a non-null
  orchestrator spec, and
- the runtime has not been explicitly marked desired `stopped` by the
  operator, and
- no budget/deadline cap has been exhausted.

When the orchestrator is not running:

- **Crash/restart:** restart with the runtime's persisted boot spec
  (harness/model/reasoning/auto/budget) and original budget clock, not a
  newly spawned crew's spec.
- **Session resume:** if the harness supports resume and a session id was
  captured, resume it with a supervisor catch-up brief. Otherwise boot
  fresh with a rehydration prompt.
- **First boot / explicitly reset:** use the orchestrator spec from the
  active manifest being provisioned (earliest active manifest when runtime
  has no spec).
- **Completion:** the managed orchestrator prompt says to run
  `crewbus supervisor complete --from orchestrator --crew <id>` for each
  finished crew, then exit. When no active orchestrated manifests remain,
  an exiting orchestrator is not restarted. If it exits while active crews
  remain without completion, it is treated as a crash and restarted up to
  `orchestratorMaxRestarts`. A running orchestrator resets its consecutive
  restart counter after `healthyResetMs`.
- **Budget:** if an orchestrator budget/deadline is exhausted, do not
  restart; mark its crew lanes `needs_attention`/paused and report it.
- **Provider limits:** if the orchestrator terminates with a classified
  quota failure, it enters `quota_blocked` and shares the same provider
  scope pause as workers. It does not consume `orchestratorMaxRestarts`;
  after the pause clears, restart/resume it with the normal catch-up path.
  Hard quota, auth, and configuration failures become `needs_attention`.
  Workers on a different provider scope are unaffected and continue; if
  the orchestrator's scope is paused, no launch on that scope may race the
  pause. The live orchestrator is told in managed mode not to manually
  respawn/spawn against a paused scope (section 6.3). Its budget clock is
  wall-clock and continues during the pause.
- **Manual kill:** `spawn-kill --to orchestrator` sets a board-level
  desired-stopped override and prints that managed crews will not be
  supervised until `supervisor resume` or `spawn --count 0`.

### 6.3 Orchestrator prompts

`buildOrchestratorPrompt` gains a `managed` mode:

- Health/respawn instructions change: the supervisor owns process liveness
  and automatic respawn; the orchestrator must not race it with manual
  `respawn` calls for managed lanes. It uses `crewbus supervisor status`
  to inspect health and focuses on approvals, triage, verification, and
  reporting.
- Exit discipline: call `crewbus supervisor complete --from orchestrator
  --crew <id>` for every finished crew before exiting; otherwise an exit
  with active crews is a crash and will be restarted.
- It receives its board's `crewId`(s), token-file reminder, and active crew
  mission.
- Provider pauses are supervisor-owned. The prompt says to inspect
  `crewbus supervisor status` / `supervisor limits`, not to respawn or
  spawn lanes against a paused scope, and not to try to bypass waits; a
  lane in `quota_blocked` is waiting for a reset, not dead. On a different
  provider scope it may continue normal coordination. It is shown the next
  reset/fallback time and affected scope.

New pure helper `buildOrchestratorRehydrationPrompt` builds a bounded
fresh-start prompt from active manifests and board state: board root, token
file path, active crew ids/missions/rosters, open lanes/checkpoints, pending
approval asks, supervisor behavior, and completion command. Used for fresh
boots (no resumable session) and available to tests. A catch-up variant is
used when resuming an existing session.

Worker fresh fallback uses the original lane prompt file when present;
otherwise `buildWorkerRehydrationPrompt` reconstructs it from the manifest
(original mission, brief id, crew context, checkpoint reference) so a
reboot after log pruning or cross-host failover still works.

### 6.4 Provider limits and provider failures

#### 6.4.1 Design input from T3 Code

T3 Code was surveyed as a design reference, not as a dependency. Its
relevant machinery has two halves:

- **Runtime failure contract.** Provider adapters normalize failures to a
  `usage_limit` class with optional `resetAt`; other failures stay
  `provider_error`, `permission_error`, etc. Adapters parse the provider's
  own evidence: OpenCode's structured error/status fields and explicit
  `Resets at <ISO>` text (429 rate/window limits; 402 empty balance is
  distinguished as non-resetting), Claude's 429/rate-limit result
  diagnostics, Codex's rate-limit snapshots plus `Try again at …` local-time
  text, and Antigravity's quota metadata/durations (`quotaResetTimeStamp`,
  `quotaResetDelay`, `Resets in …`). It also distinguishes a bare provider
  "busy" rate limit from a user's exhausted allowance where the adapter
  can tell them apart.
- **Persisted deferred recovery.** A limited thread stores recovery state
  keyed by the failed run and reset time (`runId`, `resetAt`, auto-resume,
  snooze). A scheduler resumes it after reset. An expired reset is ignored
  so a fresh failure cannot loop immediately; very overdue recovery is not
  armed (24 h cap); a reset-less refusal of a resume retries after 2, 5,
  then 15 minutes and then gives up. Auto-resume and snooze are explicit
  settings; the default is manual review. In addition, T3 probes provider
  usage windows (session/weekly/monthly/other, used percent, reset times)
  through provider-specific APIs or local harness data for its Usage view.

CrewBus adopts the normalized failure, reset-aware deferred state, stale
reset guard, bounded reset-less fallback, and shared status visibility. It
does **not** adopt proactive credential-reading provider probes in v1:
CrewBus drives eight third-party CLIs and does not own their auth stacks.
The extension point is a pure `limitProbe` input to the same pause store if
a future adapter can read a provider usage window without exposing
credentials. CrewBus managed recovery defaults to on (the operator opted
into supervision), so automatic deferral is enabled by default and bounded
by `maxQuotaFailures`; `quotaAutoResume:false` restores manual review.
T3's reset-less fallback applies to a refused resume, while CrewBus applies
the same 2/5/15-minute schedule from the first reset-less limit to recover
from short opaque 429s unattended, but still stops after the same three
automatic retries (four quota failures total).

#### 6.4.2 Evidence and classification

Classification runs only when all of these hold: the lane is dead, it has
no non-checkpoint reply, it is not already terminal/stopped/exhausted, and
its budget/deadline has not become the defining stop. The evidence source
is the exact `logPath` recorded for that run (not a glob of the newest log,
and never a previous attempt's log), plus the run record's stored launch
spec and observed failure time.

Harnesses write structured streams (opencode, claude, codex, grok, qwen,
deepseek) or plain stdout/stderr (antigravity, cursor; stderr also applies
to all). A small per-harness extractor table in
`bin/lib/provider-errors.js` pins the terminal error fields/lines and
fixture samples. Safety rules:

- Structured JSON streams: read explicit terminal error objects/fields
  (`is_error`, `api_error_status`/`api_error_type`, `error`/`turn.failed`/
  `execution.failed`-style terminal events, exit/result records) and their
  error message/code fields. Never classify assistant text, tool output,
  or task data merely because it contains words like "rate limit".
- Plain output/stderr: inspect only a bounded tail (default 64 KiB) of the
  run log and accept only terminal error-shaped records/lines with an
  explicit provider/API error marker (HTTP status/error line, provider
  error code, or the harness's fixed error envelope). Ambiguous prose is
  ignored. If no known shape matches, the failure is `unknown_crash`.
- Scan only the tail after the last boot/restart marker in that run log
  and cap line/message sizes before matching; truncated messages cannot
  trigger broad single-word matches.
- Classification is pure and deterministic for a given `(harness, text,
  observedAt, timezone, launchSpec)` and returns either no class or a
  normalized record:
  `{ class, code?, retryable, resetAt?, resetSource?, retryAfterMs?,
  message, manualRequired? }`. Stored/displayed messages are sanitized
  (URL userinfo/query/hash removed, bearer/token-like strings redacted,
  control characters stripped, bounded length); raw logs are neither copied
  into runtime nor into audit payloads.
- Classification precedence is provider quota-specific codes/messages
  first, then HTTP status, then generic error shape. For example a 403
  carrying an explicit quota code is a quota error, not an auth error.

| Class | Typical evidence | Default action |
|---|---|---|
| `usage_limit` | 429 with rate/quota/usage/subscription meaning; plan window exhausted; "usage limit exceeded"; provider rate-limit code; Retry-After/reset hint | shared deferred pause and retry per 6.4.4; never consumes crash respawn caps |
| `quota_exhausted` | 402 payment required, insufficient credits/balance, billing or workspace-admin hard cap with no reset | scope manual block + lane `needs_attention`; no automatic retry |
| `auth_error` | 401/403 invalid/missing key, expired login, permission denied without quota code | lane `needs_attention`; no automatic retry |
| `configuration_error` | invalid/unknown model or parameter, unsupported option, bad request that will repeat | lane `needs_attention`; no automatic retry |
| `session_error` | saved conversation corrupt/too large/invalid signature; model rejects resumed history | lane `needs_attention` with fresh-respawn hint; never silently discard session context |
| `provider_transient` | 408/425/5xx, overloaded, network reset/timeout/stream drop, generic provider-busy | existing bounded dead-lane crash backoff/attempt caps; record class |
| `unknown_crash` | no safe terminal match, harness bug, local crash | existing crash recovery unchanged |

Quota/credit evidence with no reset is still `usage_limit` when it could
clear on its own (short rate limit), and is retried through the bounded
opaque schedule. Evidence that explicitly says credits/billing/admin cap
is `quota_exhausted` and is not retried. A hard quota/auth/config/session
failure does not pause unrelated scopes; `quota_exhausted` creates the
scope's `manual_block`.

#### 6.4.3 Provider scope and reset parsing

`quotaScope` resolution, in order: the lane spec's explicit non-secret
`quotaScope` (1–64 chars from `[a-z0-9._:-]`), otherwise the model's
provider prefix for model-agnostic harnesses, otherwise the harness's
default provider, otherwise `harness:<driver>`:

| Harness | Default scope |
|---|---|
| claude | `anthropic` |
| codex | `openai` |
| grok | `xai` |
| antigravity | `google` |
| cursor | `cursor` |
| qwen | `qwen` |
| deepseek | `deepseek` |
| opencode / unknown model | prefix before `/` in model (e.g. `anthropic`), else `harness:opencode` |

The same scope spans orchestrators, workers, pools, and CLI launches on
that board/host. It is independent of the per-board sync state and is
recorded in the launch snapshot so later observation/respawn uses the same
bucket. No credential files or account APIs are read.

Reset parsing accepts, in descending confidence: structured ISO-8601
timestamp with `Z`/offset; epoch seconds/milliseconds from a structured
reset field; structured `Retry-After` (seconds or HTTP-date), Go duration
fields (`retryDelay`, `quotaResetDelay`), or relative text (`Resets in
4m42s`, `retry after 30s`); and an explicit harness wall-clock form
(Codex `Try again at [Mon D, YYYY ]h:mm AM/PM`) resolved in the run's
effective `TZ`/host timezone and choosing the next occurrence after the
observed failure. Rules:

- When multiple exhausted windows/candidates are present, use the latest
  valid future reset (all exhausted windows must reopen before work is
  safe).
- A timezone-less clock time is accepted only when a timezone can be
  resolved; minute-precision values add the next minute before use.
- Ignore resets at or before the failure time, unparsable timestamps, and
  reset values that would schedule an immediate retry. A valid timestamp
  beyond `maxQuotaWaitMs` is not armed; it follows the reset-too-far path
  in 6.4.4.
- Apply parser rounding safety, then `quotaResetGraceMs` (default 30 s),
  then per-lane deterministic jitter (section 6.4.4).

#### 6.4.4 Shared pauses, per-lane scheduling, and bounded retries

Provider pause state lives at `.crewbus/supervisor/provider-limits.json`
(written atomically under the per-scope lock):

```json
{
  "version": 1,
  "updatedAt": "2026-12-30T00:00:00.000Z",
  "scopes": {
    "anthropic": {
      "state": "auto_paused",
      "pausedUntil": "2026-12-30T05:00:30.000Z",
      "reason": "usage_limit",
      "resetSource": "explicit",
      "manualRequired": false,
      "failures": 1,
      "lastFailure": {
        "at": "2026-12-30T00:00:00.000Z",
        "lane": "w1",
        "runId": "run-...",
        "class": "usage_limit",
        "code": "rate_limit_error",
        "message": "redacted bounded text",
        "resetAt": "2026-12-30T05:00:00.000Z"
      }
    }
  }
}
```

`state` is `auto_paused` (temporary, expires by time) or `manual_block`
(requires operator clear). An expired automatic pause is ignored/pruned;
manual blocks never expire. Failed evidence merges by max: a new valid
reset never shortens an existing longer pause (only `clear-limit` or expiry
does), and an automatic event never clears a `manual_block`. On load, an
automatic pause farther than `maxQuotaWaitMs` into the future (for example
after a backward clock jump or corrupt write) is surfaced and treated as
`reset_too_far` manual block rather than an unbounded silent wait.

Per-lane behavior when a dead, unreplied lane classifies as `usage_limit`:

1. Increment the lane's `quotaFailures` (starting at 1) and record
   `failureClass`, log/run evidence, and `quotaScope` in runtime/journal.
2. If `quotaFailures >= maxQuotaFailures` (default 4) or
   `quotaAutoResume` is false, stop automatic retry: `needs_attention`
   for this lane. Still record/extend the shared pause for `usage_limit`,
   so other lanes do not immediately repeat the failure; with
   `quotaAutoResume:false` the scope pause expires normally for future
   explicit launches. `respectProviderLimits:false` bypasses this entire
   quota path for that crew (see operator controls).
3. With a usable future reset within `maxQuotaWaitMs` (7 days default):
   set scope `pausedUntil` to `max(existing, resetAt + grace)`;
   `nextAttemptAt = pausedUntil + deterministicJitter(scope, lane, resetAt)`
   for workers (orchestrator: `nextAttemptAt = pausedUntil`, no jitter).
4. Without a usable reset (missing, invalid, or already past): use
   `quotaOpaqueBackoffMs[quotaFailures - 1]` for failures 1–3, i.e. 2, 5,
   then 15 minutes. Extend the shared scope pause by at least that delay
   and set the lane's `nextAttemptAt` to the pause plus worker jitter
   (orchestrator: no jitter). A reset learned on any retry is handled by
   rule 3; another reset-less failure advances to the next delay; failure 4
   hits the cap in rule 2.
5. A reset later than `maxQuotaWaitMs` is not armed: mark the scope
   `manual_block` with `reason: "reset_too_far"` and the lane
   `needs_attention`, showing the reported reset for the operator. This
   avoids a week-long invisible wait.

`deterministicJitter(scope, lane, resetAt)` hashes those inputs to
`0..quotaResumeJitterMs` (default 60 s) so a fleet sharing a reset does not
stampede at the same second. The orchestrator retries first at the pause's
expiry (no jitter), workers stagger. A scope pause blocks **all** launches
in that scope—supervisor worker/orchestrator/pool launches, foreground pool
replacements/queue starts, direct CLI spawn/respawn/launch, and remote
launch paths. It never kills or pauses an already-running process; that
process may finish or fail on its own, and its failure joins the same
scope pause. Lanes already in `quota_blocked` transition to
`needs_attention` if their budget/deadline expires first.

A healthy run of `healthyResetMs` resets the lane's `quotaFailures` (and
crash counters) so long-lived work across successive windows does not
accumulate a false cap; a lane that repeatedly fails right after each
scheduled retry does hit the cap. Crash launch failures, auth/config
errors, and manual stops do not increment `quotaFailures`; conversely a
quota failure never increments crash `respawns`, `attempts`-for-cap, or
orchestrator restart counters. `attempts` still counts launches for audit.

Operator controls:

- `crewbus supervisor limits [--json]` shows active/expired scopes, reset
  source/time, blocked lanes, per-lane quota failures, last sanitized
  evidence, and next attempts.
- `crewbus supervisor clear-limit --scope <key> [--reason "..."]` clears
  the shared pause/manual block and resets `quotaFailures`,
  `quotaBlockedUntil`, and `nextAttemptAt` for non-terminal lanes that
  were `quota_blocked` by that scope so the next reconcile can retry
  immediately. It does not re-arm terminal lanes; `supervisor resume
  --crew <id>` remains the explicit re-arm for sticky `needs_attention`
  (and resets lane counters, but does not clear a shared pause). This is
  the recovery path for hard quota, reset-too-far, and wrong reset claims.
- `spawn`, `respawn`, `launch`, and foreground pool launches refuse a
  paused scope with the scope, reset/next time, and guidance; local operator
  `--ignore-limit-pause` bypasses the gate for one requested manual lane
  launch (for a pool, only that one lane; queued lanes remain gated).
  Remote API requests and orchestrator-token actions cannot use the
  override. `supervisor resume --crew` also does not bypass a pause.
- `quotaAutoResume:false` records the shared pause but sends the lane to
  `needs_attention` instead of scheduling an automatic retry; operator
  clears/resumes explicitly. `respectProviderLimits` defaults to `true`;
  setting it `false` is an explicit per-crew escape hatch that disables
  quota classification and pause gating for that crew's own lanes (legacy
  loop-risk behavior) and never creates, extends, or clears pauses for
  other crews.

## 7. Restart policy and defaults

Defaults (overridable in manifest policy or future board config):

| Setting | Default | Meaning |
|---|---|---|
| `managed` | `true` for orchestrated local crews; `false` for ad-hoc | whether supervisor auto-manages |
| `autoRespawn` | `true` | enable automatic lane recovery |
| `maxLaneRespawns` | `3` | per lane, excluding initial launch |
| `maxTotalRespawns` | `24` | per crew safety valve |
| `backoffMs` | `[5000, 30000, 120000]` | nth respawn waits array[n-1], last value repeats |
| `healthyResetMs` | `300000` | sustained uptime resets consecutive respawn counter (not total cap) |
| `resumeSession` | `true` | prefer harness resume when supported and id captured |
| `freshFallback` | `true` | fresh/rehydrated launch when resume unavailable |
| `orchestratorMaxRestarts` | `5` | consecutive orchestrator restarts before `needs_attention` |
| `orchestratorBackoffMs` | `[2000, 10000, 30000, 60000, 120000]` | orchestrator backoff |
| `respectProviderLimits` | `true` | classify terminal provider failures and honor shared scope pauses |
| `quotaAutoResume` | `true` | automatically schedule retries after provider limits/pauses |
| `maxQuotaWaitMs` | `604800000` (7 d) | refuse to arm an automatic wait for a reset farther out |
| `maxQuotaFailures` | `4` | quota failures per lane without a healthy run before `needs_attention` |
| `quotaOpaqueBackoffMs` | `[120000, 300000, 900000]` | reset-less quota fallback waits (2, 5, 15 min) |
| `quotaResumeJitterMs` | `60000` | deterministic per-lane stagger after a shared reset |
| `quotaResetGraceMs` | `30000` | safety delay after reported reset before retry |

Rules:

- A lane that already replied (oneshot), was explicitly stopped/killed, or
  exceeded budget/deadline is never auto-respawned.
- Worker `--auto` mode is already recorded in the manifest; managed
  auto-respawn preserves it. Manual CLI `respawn` keeps its existing
  `--auto` confirmation requirement.
- Failed launch attempts consume an attempt and backoff slot; the last
  error appears in status. A launch refused because its provider scope is
  paused is a deferral, not a failed launch: it consumes no attempt or
  backoff slot.
- Ordinary crashes and `provider_transient` exits consume the bounded crash
  restart counters. Classified provider quota/limit exits use the separate
  `quotaFailures` schedule in 6.4.4 and never consume crash caps.
- Hard quota (`quota_exhausted`), auth, configuration, session, and
  reset-too-far failures go directly to sticky `needs_attention` without
  automatic retries and without consuming crash caps.
- After either cap, `needs_attention` is sticky until operator `supervisor
  resume --crew <id>` (resets lane counters) or manual `respawn` (resets
  that lane's counter/backoff).
- Every mutating action checks the lease immediately before executing and
  has a per-lane lock; duplicate launches are prevented by checking current
  live identity + unresolved run intent. Launch actions also re-check the
  shared provider pause under the lane lock before writing an intent.

## 8. Reconciler algorithm

Run immediately at startup, then every `--interval` (default 1000 ms).
Each tick:

1. **Acquire/renew lease.** If follower, wait without mutating.
2. **Load** all manifests (`crews/*.json`), runtime files, run records,
   and shared `supervisor/provider-limits.json`; validate all of them.
   Quarantine corrupt manifests/state/pause files and surface a warning. A
   corrupt pause file is treated as no pause (so it cannot block launches
   forever), while manual-block state is honored only when the file is
   valid.
3. **Observe** lane process identities (pid alive + start time + hostId +
   bootId), replies, budgets/deadlines, `agents` records, live
   worker-sessions, and exact run-log terminal evidence for newly dead
   lanes. Adopt live lanes whose agent/run records match this board/crew and
   current host identity; never spawn a second process for an already-live
   matching lane. Never read a live lane's log to classify it.
4. **Classify** each lane and the board orchestrator using section 6.
   Update runtime phases/attempts/session ids. When a dead unreplied lane
   classifies as a provider failure, atomically max-merge the shared scope
   pause before planning; hard quota creates a scope `manual_block`.
   Expired automatic pauses are ignored/pruned. Quota classification never
   increments crash attempt counters.
5. **Plan** actions for this tick:
   - stop/terminal state updates;
   - worker respawns whose backoff elapsed and attempts remain;
   - provider-deferred lanes whose pause and per-lane `nextAttemptAt`
     elapsed, transitions to `needs_attention` on cap/budget expiry, and
     rescheduling if a shared pause was extended by another failure;
   - pool queue launches up to concurrency limit, skipping scopes whose
     shared pause is active;
   - orchestrator start/resume/rehydrate if desired and backoff elapsed,
     likewise deferred while its scope is paused;
   - operator-requested stops/kills and `clear-limit` effects;
   - no action for terminal/capped/uncertain lanes or paused scopes.
6. **Execute** actions one at a time:
   - re-check lease ownership/epoch before each;
   - take per-lane lock;
   - re-read lane state and shared provider pause under lock to avoid
     double launch or racing a newly updated pause; for scoped launches,
     use the scope lock around the pause check and pause update;
   - write run intent; call shared boot/respawn/rehydrate helper with
     `crewId`, `runId`, `quotaScope`, env policy, and prompt/log paths;
   - update agent record, worker-session, runtime, run journal;
   - append audit chain record and bounded supervisor journal.
   - On launch failure: record error, consume attempt, schedule backoff,
     continue other lanes. If the failure is itself a provider failure,
     classify/merge per section 6.4 instead. A pause refusal defers without
     consuming an attempt.
7. **Persist** runtime and status snapshot atomically; write pause updates
   atomically under the per-scope lock. Emit transitions (not every tick)
   to journal.
8. **Sleep** until next interval, next scheduled lane/pause deadline
   (capped by interval), or signal.

Ordering favors orchestrator restart before/alongside workers so new
workers have a coordinator; independent lanes proceed even if one lane
fails. On startup with old live lanes, adopt them before planning any
replacement.

## 9. CLI and API surface

### 9.1 Commands

```
crewbus supervisor run [--board <path>] [--interval <ms>] [--once] [--env-file <path>] [--json]
crewbus supervisor status [--board <path>] [--json]
crewbus supervisor install [--scope user|system] [--env-file <path>] [--no-start] [--dry-run] [--print-only]
crewbus supervisor uninstall [--scope user|system]
crewbus supervisor complete --from orchestrator --crew <id> [--summary "..."] [--token <t>]
crewbus supervisor stop --crew <id> [--keep-running] [--reason "..."] [--from orchestrator] [--token <t>]
crewbus supervisor resume --crew <id> [--from orchestrator] [--token <t>]
crewbus supervisor adopt --crew <id> [--from orchestrator] [--token <t>]
crewbus supervisor limits [--board <path>] [--json]
crewbus supervisor clear-limit --scope <key> [--reason "..."] [--board <path>]
```

- `run`: foreground daemon entry used by the OS service; also usable
  manually. Handles SIGINT/SIGTERM by releasing lease and exiting.
- `status`: read-only; joins manifests + runtime + agent liveness. `--json`
  schema below.
- `install|uninstall`: OS service management (section 10).
- `complete`: token-checked orchestrator action; marks the manifest
  `completed` with summary in `resolution`, writes audit record. Does not
  kill live processes; supervisor stops restarting that crew immediately.
- `stop`: marks `stopped`; by default terminates live lanes belonging to
  that crew (via safe process-tree kill); `--keep-running` only stops
  supervision. If no active orchestrated manifest remains after a stop,
  supervisor stops the orchestrator (kill if still alive after a short
  grace) unless another active crew needs it.
- `resume`: re-arms a stopped/completed/failed/needs_attention crew by
  setting state `active`, resetting lane attempt/quota counters and
  backoff, and desired lanes to running where appropriate; it does not
  clear shared provider pauses, so launches remain gated until the pause
  expires or `clear-limit` is used. Supervisor reconciles.
- `adopt`: flips an ad-hoc/unmanaged manifest to `managed:true` and active
  so the supervisor takes ownership.
- `limits`: read-only list of provider scopes with state, reset/manual-block
  time, failure count, last sanitized failure, and blocked lanes; `--json`
  emits the same `providerLimits` array as `status --json`. Expired
  automatic pauses are shown as expired or pruned without mutating files.
- `clear-limit`: local operator recovery for `manual_block` and bad reset
  claims. Clears the scope pause/manual block and resets `quotaFailures`
  for lanes blocked by that scope. It does not re-arm terminal lanes
  (`resume` remains required) and does not kill or restart anything; the
  next reconcile tick notices the cleared file.
- Local operator commands (`run`, `install`, `uninstall`, `status`,
  `stop`, `resume`, `adopt`, `limits`, `clear-limit`) follow the
  existing local-CLI trust model; when `--from` is supplied, token+role
  are checked. `clear-limit` is local-operator-only: remote requests and
  orchestrator-token actions cannot clear a provider pause. `complete`
  always requires orchestrator identity/token and a new RBAC action
  `supervise` (orchestrator only).

### 9.2 `status --json` shape

```json
{
  "board": "/abs/.crewbus",
  "supervisor": {
    "installed": true,
    "scope": "user",
    "serviceId": "abc123def456",
    "running": true,
    "leader": true,
    "epoch": 3,
    "lease": { "ownerPid": 222, "expiresAt": "..." },
    "lastReconcileAt": "...",
    "intervalMs": 1000
  },
  "providerLimits": [
    {
      "scope": "anthropic",
      "state": "auto_paused",
      "pausedUntil": "2026-12-30T05:00:30.000Z",
      "reason": "usage_limit",
      "resetSource": "explicit",
      "manualRequired": false,
      "failures": 1,
      "lastFailure": {
        "at": "2026-12-30T00:00:00.000Z",
        "lane": "w1",
        "runId": "run-...",
        "class": "usage_limit",
        "code": "rate_limit_error",
        "message": "redacted bounded text",
        "resetAt": "2026-12-30T05:00:00.000Z"
      }
    }
  ],
  "orchestrator": {
    "lane": "orchestrator",
    "desired": "running",
    "phase": "running",
    "pid": 333,
    "runId": "run-...",
    "restarts": 1,
    "attempts": 2,
    "failureClass": null,
    "nextAttemptAt": null,
    "sessionId": "ses-...",
    "harness": "opencode",
    "model": null,
    "reasoning": null,
    "quotaScope": "anthropic",
    "quotaFailures": 0,
    "quotaBlockedUntil": null
  },
  "crews": [
    {
      "id": "crew-...",
      "kind": "crew",
      "state": "active",
      "missionSubject": "...",
      "workers": [
        {
          "name": "w1",
          "phase": "running",
          "desired": "running",
          "pid": 444,
          "runId": "run-...",
          "respawns": 1,
          "attempts": 2,
          "failureClass": null,
          "quotaScope": "anthropic",
          "quotaFailures": 0,
          "quotaBlockedUntil": null,
          "nextAttemptAt": null,
          "sessionId": "ses-...",
          "lastError": null
        }
      ]
    }
  ],
  "totals": {
    "activeCrews": 1,
    "runningWorkers": 1,
    "quotaBlocked": 0,
    "needsAttention": 0
  }
}
```

Ad-hoc manifests appear with their kind and unmanaged policy. Corrupt files
are listed under `warnings`. Quota fields are always present (null/0 when
unused); human output shows the pause reset and `clear-limit` guidance when
a scope is paused or manually blocked.

### 9.3 Other surfaces

- `crewbus doctor`: checks installed service status, live lease heartbeat,
  env-file presence/permissions if configured, active crews with dead
  lanes and no supervisor, lanes in `needs_attention`, active/manual-blocked
  provider pauses (showing scope, reset or reason, and `clear-limit`
  guidance), and lanes whose pause expired but have not been reconciled.
- `spawn-status` / `supervisor status`: show manifest crew id, supervisor
  phase, respawn count, next retry, failure class, quota scope/failures, and
  quota block/reset time. Existing fields remain compatible; JSON adds only
  new keys.
- `storage`: includes `crews/` and `supervisor/` sizes (including
  `provider-limits.json`); active manifests and pause state are never
  pruned by storage/prune.
- Board export/import includes `crews/` (configuration only); supervisor
  runtime, lease, service metadata, and `provider-limits.json` stay local
  and are not exported.
- `web`/dashboard: optional read-only supervisor summary endpoint
  (`GET /api/supervisor/status`) includes `providerLimits`; no control
  actions in v1.

## 10. OS service integration

Per-board service identity = short hash of the canonical real board path
(plus platform/user scope), so multiple boards on one host do not collide.
Service definitions invoke absolute Node and CrewBus CLI paths, pass
`supervisor run --board <canonical board> [--env-file <abs path>]`, capture
the install-time `PATH` (non-secret) so harness binaries resolve, and do not
embed credential values.

| OS | Default scope | Service artifact | Boot/login behavior | Crash behavior |
|---|---|---|---|---|
| Linux | user | `~/.config/systemd/user/crewbus-supervisor-<id>.service` | `WantedBy=default.target`; `loginctl enable-linger $USER` for pre-login (installer offers/attempts; reports if unavailable) | `Restart=always`, `RestartSec=2` |
| Linux (system) | system | `/etc/systemd/system/crewbus-supervisor-<id>.service` | `WantedBy=multi-user.target` (root required) | same |
| macOS | user | `~/Library/LaunchAgents/com.crewbus.supervisor.<id>.plist` | `RunAtLoad=true` at login | `KeepAlive=true`, `ThrottleInterval=5` |
| macOS (system) | system | `/Library/LaunchDaemons/com.crewbus.supervisor.<id>.plist` | boots at startup (root required) | same |
| Windows | user | Scheduled Task `CrewBus Supervisor (<id>)` + generated `.cmd`/wrapper under `%LOCALAPPDATA%\crewbus\supervisor\` | `AtLogOn` | Task Scheduler restart-on-failure; no execution time limit |
| Windows (system) | system | Scheduled Task at `AtStartup`, principal SYSTEM | boots before login (admin required) | same |

Additional rules:

- **Supervisor restart must not kill crew processes.** On Linux use
  `KillMode=process` for the supervisor unit so managed detached processes
  survive a supervisor restart and are adopted by the new supervisor. On
  all platforms, worker/orchestrator processes are detached; service stop
  terminates the supervisor, not the crew. `supervisor uninstall` prints
  that running lanes continue unsupervised unless explicitly stopped.
- **Environment / credentials.** systemd user, launchd, and Task Scheduler
  do not inherit interactive shell exports. `--env-file <path>` is loaded
  by `supervisor run` before reconciliation/launches (KEY=VALUE, comments,
  optional quotes, no shell expansion, values override inherited env, never
  logged). The installer requires an existing readable file (or explicit
  `--allow-missing-env-file`) and warns if mode is broader than `0600`
  (POSIX; Windows ACL guidance is printed). Never copy secrets into unit,
  plist, task XML, wrapper, manifest, or status.
- **Pre-login/system scope** needs harness binaries and auth available to
  the service account. Installing under root/SYSTEM while harness auth
  lives in a user's home will fail authentication; the installer warns.
  Default to user scope; document system scope for headless servers with
  service-account credentials.
- **PATH** is captured at install time into the service definition (or
  generated wrapper) and can be overridden by `--env-file`. Harness binary
  discovery must work in the service environment.
- **Quoting/path safety**: board paths may contain spaces or special
  characters. Use argument arrays for launchd/systemd where possible,
  tested XML escaping for plists and Task Scheduler XML, and generated
  wrapper quoting for Windows. Never interpolate unescaped paths into
  shell commands.
- **No service manager available**: `install` fails clearly with a printed
  `supervisor run` command and manual scheduler instructions; `--print-only`
  emits the generated artifact without installing/starting.
- `install --dry-run` prints actions without touching OS; `--print-only`
  prints rendered files/content.

## 11. Integration with existing launch paths

All local process launches go through shared helpers that accept optional
`{ crewId, runId, manifestLane }`, write the run intent/result, and stamp
agent/worker-session records. Shared locks guard boot operations. Before
writing an intent, every launch helper resolves the launch spec's
`quotaScope` and checks `provider-limits.json` under the scope lock; an
active pause or manual block refuses the launch with scope/reset/guidance
unless it is a single local-operator launch with `--ignore-limit-pause`.
Remote requests, orchestrator-token actions, and managed supervisor actions
cannot bypass the gate. A refused launch creates no run record and consumes
no lane attempt. All launch snapshots carry `quotaScope`, and run records
carry the exact log path used for later classification.

- **`spawn`**: creates a `crew` manifest (or updates/creates `orchestrator`
  manifest for `--count 0`), records worker specs, uses managed
  orchestrator prompt. Direct boot remains immediate; supervisor adopts the
  running lanes. If the CLI crashes before booting a lane, supervisor sees
  the active manifest and launches it. If a scope is paused, refuses before
  manifest boot with reset/guidance; `--ignore-limit-pause` is local-only
  and applies to that one invocation. Existing outputs/tests remain valid
  (additional lines optional/behind normal behavior).
- **`launch` / local web `/api/launch`**: delegates to same spawn path /
  shared manifest helper. Update `packages/contracts/launch.json` only if
  new optional fields are exposed; default behavior is managed.
- **`pool` / `pool-resume`**:
  - Always create/update a `pool` manifest with queue config/specs.
  - Queue launches are grouped on their resolved `quotaScope`; an active
    scope pause defers selecting waiting lanes in that scope while allowing
    other scopes and already-running lanes to continue. Deque order is
    preserved when a lane is skipped (no reordering to the back of the queue).
  - If a live supervisor owns the board lease, foreground `pool`/
    `pool-resume` registers desired state and yields supervision to it
    (prints a message; returns status or waits per existing mode).
  - If no supervisor is live, existing foreground loop continues to work,
    keeps runtime/manifest mirrored, and checks for a live supervisor lease
    each tick so it can yield cleanly.
  - Supervisor pool semantics match existing pool: max `poolSize` active,
    launch queued lanes in order, completed/exited lanes free capacity;
    dead unreplied workers count done with a respawn hint; no same-name
    auto-respawn for pool lanes; completion when all queue lanes are done.
  - `pool-state` remains readable/mirrored for backward compatibility.
  - With no supervisor leader, the foreground pool also classifies dead
    workers it owns from their exact run log via the shared classifier,
    max-merges `provider-limits.json`, and honors pauses. A queued or
    retried worker refused by a pause records a deferred next wake instead
    of consuming a crash respawn. Direct one-shot CLI launches are only
    gated at start; without a supervisor or pool there is no background
    process to classify their later exits, and status/doctor surface any
    dead workers for operator action.
- **`respawn`**: if the target crew is stopped/completed, fail with
  `supervisor resume --crew <id>` guidance (legacy manifest-less workers
  unchanged). Under an active manifest, acquire lane lock, re-arm desired
  running if needed, reset that lane's respawn counter/backoff, boot with
  existing session/resume rules, record run/attempt; supervisor adopts.
  Respawn refuses a paused scope unless local `--ignore-limit-pause`; it
  does not clear a shared pause, so booting into a scope paused by another
  lane is explicitly forced. A local manual respawn of a lane in
  `needs_attention` resets that lane's quota failures but leaves scope
  manual blocks in place (use `clear-limit`).
- **`spawn-kill` / `stop`**: mark affected manifest lanes `stopped` (and
  resolve active crews for `--all`); kill using process-tree-safe logic.
  Killing `orchestrator` sets a board-level orchestrator desired-stopped
  override and warns about active crews.
- **`provisionOrchestrator`**: wrap check+boot in the shared lane lock (and
  use supervisor-aware helper when installed) to remove the concurrent
  double-boot race for legacy and managed paths.
- **Remote `/api/spawn` / `/api/launch` / relay dispatch**: every local
  boot records a manifest. Worker-only remote spawn creates an `ad-hoc`
  manifest with `managed:false` (launch spec and run records preserved;
  operator can `supervisor adopt`); orchestrated launch creates a managed
  `crew` manifest. No remote caller can enable secret capture or bypass
  manifest validation.
- **`--cmd`**: remains recorded but not applied by launch target selection,
  preserving existing behavior; supervisor never invents a command.

## 12. Security and safety

- Supervisor runs with the invoking user's privileges. System scope is
  explicit, requires elevation, and warns about credential/workspace access.
- Manifests contain mission text and env allowlist names only. Tokens,
  service env-file values, and harness credentials are never written to
  manifests, runtime, journals, status, service units, or audit payloads.
- `--env-file` is read at process start; values are not echoed. POSIX mode
  must be owner-only (warn otherwise); Windows guidance requires restricting
  ACLs to the service account.
- Local board files remain in the existing trust boundary: anyone with
  write access to `.crewbus/` can edit state. The supervisor validates
  manifest fields (harness whitelist, path rules, policy bounds, max
  lengths) and never executes arbitrary fields such as `cmd`.
- `provider-limits.json` is local runtime state: never synced, exported,
  backed up, logged in full, or embedded in status/audit. It stores only
  normalized scope/class/code/timestamps/counters and bounded sanitized
  messages; raw provider output and credentials are never copied. Scope
  names from manifests are validated; lock filenames hash the scope key, so
  arbitrary labels cannot traverse paths or collide.
- Provider-limit bypasses are local-operator-only. Remote HTTP/relay
  requests and orchestrator-token actions cannot pass
  `--ignore-limit-pause` or call `clear-limit`. The classifier treats run
  logs as untrusted text: bounded tail, size/line caps, no execution, and
  malformed/truncated input falls back to `unknown_crash`.
- No credential stores or provider usage/billing APIs are read in v1. A
  future usage-probe extension stays behind the pure probe interface and
  requires a security review for credential handling before enablement.
- Auto-respawn is bounded per lane and per crew, and provider-limit
  retries have their own bounded counter, maximum wait, and manual-block
  path. Intentional stop/kill/completion, completed replies, and budget
  exhaustion are never undone automatically.
- Cross-host sync of manifests (Phase 4) is capability-gated, schema
  validated, and never syncs runtime, env files, session caches, or secrets.
- Audit chain records only control-plane actions (launch/respawn/stop/
  complete/resume/adopt/clear-limit) with actor `orchestrator` and
  `data.by = "supervisor"` or the operator actor; high-frequency health
  observations and automatic quota pause transitions stay in the local
  supervisor journal/runtime.

## 13. Failure matrix and guarantees

| Failure | Expected behavior |
|---|---|
| Worker process dies before reply | Respawn after backoff using same session when possible; fresh/rehydrated otherwise; attempts expire to needs_attention |
| Worker exits after reply (oneshot) | Mark completed; no respawn |
| Worker killed via `spawn-kill` / crew stopped | Mark stopped; no respawn |
| Worker budget/deadline exceeded | Mark exhausted; no respawn |
| Dead worker log classifies `usage_limit` with usable future reset | Lane enters `quota_blocked`; shared scope pause max-merged; retry after reset+grace+jitter; crash respawn caps untouched |
| `usage_limit` without usable reset (missing/expired/invalid) | Shared scope pause extended by opaque backoff 2, 5, 15 min; fourth quota failure makes lane `needs_attention` |
| Reported reset farther than `maxQuotaWaitMs` | Scope `manual_block` (`reset_too_far`) + lane `needs_attention`; reset shown for operator |
| Hard quota (402, credits/balance/billing/admin cap) | Scope `manual_block` + lane `needs_attention`; no automatic retry |
| Permanent auth/configuration/session failure | Lane `needs_attention` with class and fresh-respawn hint where applicable; no automatic retry |
| Transient provider/network error (408/425/5xx, overload, stream reset) | Existing bounded crash backoff/caps; class recorded/displayed |
| Launch attempted while scope paused | Refused/deferred before intent or attempt; other scopes continue; remote/orchestrator cannot bypass; local `--ignore-limit-pause` forces one manual launch |
| Two lanes (or orchestrator) fail on same provider window | One shared pause merged by max; shorter later reset cannot shorten it; deterministic jitter staggers retries |
| Another lane hits quota while a worker is live | Live worker is not killed; its own later failure joins the pause; running work continues |
| Budget/deadline expires during quota wait | Lane `exhausted`/`needs_attention`; no retry; pause remains for other lanes until cleared/expired |
| Reset claim is wrong; scheduled retry still limited | Retry fails, `quotaFailures` advances; reset-less fallback takes over; fourth failure `needs_attention` |
| Corrupt `provider-limits.json` | Quarantined with warning; treated as no pause; lanes remain bounded by counters/policy; no crash loop |
| Clock jumps backward/forward while paused | On load, pause beyond `maxQuotaWaitMs` becomes `manual_block`; an early-expiring pause retries once and advances failure count if still limited |
| Orchestrator hits provider usage limit | Shares scope pause and `quota_blocked`; resumes after reset without consuming `orchestratorMaxRestarts`; other-scope workers continue |
| Orchestrator hits hard quota/auth/config failure | `needs_attention` + scope `manual_block` where applicable; no restart loop; status/doctor report |
| Orchestrator crashes/exits with active crews | Restart with saved spec; resume session or rehydrate; catch-up includes active crews |
| Orchestrator completes all active crews and exits | No restart; orchestrator runtime idle/stopped |
| Orchestrator exits repeatedly (5 defaults) | Needs attention; stop restart loop; status/doctor report |
| Supervisor process killed (SIGKILL) | OS service restarts it; stale lease expires/taken; live lanes adopted; pending backoff resumes; no duplicate live lanes |
| Two supervisors started manually | Atomic lease yields one leader; other follows/waits without mutating |
| CLI spawn races supervisor boot | Per-lane lock + run intent + live check prevents duplicate; one actor records |
| Host reboot | OS starts service; bootId/start-time proves old pids dead; manifests reconstructed; unfinished lanes/orchestrator relaunched automatically; completed/stopped/budget lanes untouched |
| Same pid alive after reboot (unrelated process) | Boot-id/start-time mismatch marks lane dead; supervisor never kills the unrelated pid |
| Corrupt manifest | Quarantined + warning; other crews continue; no silent data loss |
| Supervisor crashes between intent and pid write | Grace check via run markers; uncertain state surfaced; bounded retry after grace |
| Harness binary/auth missing after reboot | Launch fails; bounded backoff then needs_attention with visible error |
| Host permanently lost | v1: no automatic failover. Phase 4: fenced supervisor on promoted replica relaunches from synced manifests (fresh rehydration; sessions host-local) |

**Guarantees**

- No intentional stop/completion/budget-exhausted lane is auto-restarted.
- No provider quota/limit can cause an unbounded respawn loop: every retry
  is gated by a shared pause or bounded opaque backoff and a per-lane quota
  cap, with permanent classes stopping at `needs_attention`.
- No automatic or remote launch starts in a paused scope; a pause never
  kills an already-running lane.
- At most one active supervisor mutates a board on one host.
- Every automatic eligibility decision is bounded by manifest policy and
  attempt counters; status shows why a lane is not running.
- Recovery never requires the previous process memory; it is reconstructible
  from durable board state + local runtime + harness sessions.

## 14. Acceptance criteria

The implementation is done when:

1. Killing a managed worker process (SIGKILL) causes the supervisor to
   respawn it after backoff with the stored model/reasoning/env policy/cwd;
   `supervisor status` shows attempts and next retry; a non-checkpoint reply
   or manual kill stops restarts.
2. Killing the orchestrator process while a crew is active restarts it
   (session resume where available, rehydration otherwise) with the active
   crew and token-file context; it does not restart after all crews complete.
3. Killing the supervisor (`kill -9`) and starting it again (or service
   restart) adopts live lanes without duplicate launches and continues
   pending respawns; a second concurrent supervisor stays follower.
4. A simulated reboot (all recorded pids dead/stale, including a recycled
   live pid) followed by supervisor startup relaunches unfinished lanes and
   the orchestrator; completed/stopped/budget lanes are untouched.
5. `supervisor install` installs an idempotent per-board user service on
   Linux/systemd, macOS/launchd, and Windows/Task Scheduler, with
   `status`/`uninstall`; generated artifacts are tested for paths with
   spaces and XML/shell escaping; docs explain system scope and env file.
6. Concurrent `spawn`/`launch`/supervisor paths never boot two live lanes
   with the same name; `provisionOrchestrator` has a single-flight lock.
7. `pool`/`pool-resume` keep legacy behavior with no supervisor and yield
   to a live supervisor; pool queues recover after reboot.
8. Manifests/journals/status contain no secrets; env file handling meets
   permission/parsing rules; invalid manifests are safely rejected; pause
   state stores only normalized fields and sanitized bounded messages.
9. Fixture-based classifier tests cover each supported harness's terminal
   log shapes and reset forms; assistant/tool/task text is never classified;
   expired, past, absurd, and timezone-less (when no TZ) resets are handled;
   a 403 carrying an explicit quota code classifies as quota, not auth.
10. A managed worker ending with `usage_limit` and a future reset enters
    `quota_blocked`: no respawn occurs before reset+grace+jitter (including
    across supervisor restart and host reboot), one retry occurs after, crash
    respawn caps are untouched, and `status`/`supervisor limits`/`doctor`
    show scope, reset, reason, and next attempt.
11. Lanes and orchestrator sharing a scope merge into one max-reset pause; a
    later shorter reset cannot shorten it; different scopes continue; live
    lanes are never killed by a pause; launch paths (supervisor, CLI
    spawn/respawn, pool, remote) refuse/defer in a paused scope, while local
    `--ignore-limit-pause` bypasses exactly one manual launch.
12. A reset-less `usage_limit` extends the shared pause and retries at 2, 5,
    then 15 minutes, reaching `needs_attention` on the fourth failure; hard
    quota creates `manual_block`; reset beyond 7 days creates
    `reset_too_far`; `clear-limit` + `resume` recovers; an early-expiring
    wrong reset advances the failure count instead of spinning.
13. Auth/configuration/session failures go to `needs_attention` with class
    and appropriate hint without auto-retry; transient provider errors stay
    on bounded crash backoff; budget/deadline expiry during a quota wait
    stops retries; `quotaAutoResume:false` and `respectProviderLimits:false`
    match section 6.4.4.
14. A foreground pool with no supervisor honors and updates shared pauses
    without reordering its queue or consuming crash respawns, and pause state
    survives a simulated reboot without an early launch.
15. `npm test` passes including new unit/integration/fault-injection tests,
    `node sync-embeds.mjs --check` passes, and a manual reboot smoke is
    recorded for each OS scope in the release checklist.

Phase 4 (cross-host failover) acceptance is separate and does not block
single-host v1 delivery.
