# Orchestrator Resilience — Implementation Tasks

Companion to [ORCHESTRATOR_RESILIENCE_SPEC.md](ORCHESTRATOR_RESILIENCE_SPEC.md).
This is the execution checklist for the deterministic supervisor, durable
crew state, provider failure/usage-limit recovery, OS service autostart,
and reboot recovery.

Status: proposed, not started.

## Working rules

- Keep CrewBus zero-dependency and Node >= 18 compatible.
- Preserve existing behavior and tests when no supervisor is installed or
  running. Existing crews without manifests are legacy/unmanaged.
- Route all local process launches through shared helpers; do not create a
  second launch path that bypasses locks, run records, or manifest capture.
- Never persist tokens, env values, or credentials in manifests, runtime,
  journals, status output, or OS service definitions.
- Every task is done only when its unit/integration tests pass and
  `node --check` succeeds for touched JS files.
- Update the spec if implementation reveals a necessary design change.

Suggested delivery slices (each independently reviewable):

1. **Slice A (foundations):** R0.1–R0.6 (includes provider-failure
   classifier, reset parsing, and shared pause store).
2. **Slice B (core supervisor):** R1.1–R1.4.
3. **Slice C (launch integration + pools):** R1.5–R1.7.
4. **Slice D (OS service + reboot):** R2.1–R2.4.
5. **Slice E (hardening, docs, release gate):** R3.1–R3.4.
6. **Slice F (optional cross-host failover):** R4.1–R4.3.

---

## Phase 0 — Contracts and durable foundations

### R0.1 Contracts, constants, and board layout

**Depends:** none

- [ ] Add `packages/contracts/supervisor.json` defining:
  - crew manifest v1 (`kind`, `state`, worker desired states, policy keys,
    orchestrator spec, worker spec, resolution);
  - runtime phases and run journal phases;
  - `supervisor status --json` top-level shape (including
    `providerLimits` and per-lane quota fields);
  - provider failure classes, reset sources, `provider-limits.json` v1
    shape, and classifier result schema;
  - service installation metadata shape and service scopes.
- [ ] Add board dirs in `bin/lib/store.js` (`dirs` + `ensureBoard`):
  - `crews/`
  - `supervisor/`
  - `supervisor/runtime/`
  - `supervisor/runs/`
- [ ] Add new value-taking CLI flags to `VALUE_FLAGS` as needed:
  - `--crew`, `--scope`, `--env-file`, `--interval`, `--summary`, `--reason`,
    plus any final flag names chosen during R1.4. Boolean flags (`--once`,
    `--dry-run`, `--print-only`, `--no-start`, `--keep-running`,
    `--allow-missing-env-file`, `--ignore-limit-pause`) do not need
    entries.
- [ ] Add shared constants/defaults module for policy, lease TTL/renew,
  intervals, limits, phase/state names, provider failure classes, quota
  policy defaults (`respectProviderLimits`, `quotaAutoResume`,
  `maxQuotaWaitMs`, `maxQuotaFailures`,
  `quotaOpaqueBackoffMs:[120000,300000,900000]`,
  `quotaResumeJitterMs:60000`, `quotaResetGraceMs:30000`), and scope rules.
- [ ] Keep `.crewbus/crews/` out of `SYNC_SUBS` for v1 (Phase 4 adds it);
  `provider-limits.json` is never synced, exported, or backed up.
- [ ] Tests: board layout creation, contract JSON parses, defaults frozen
  in a unit test.

**Done when:** new board dirs exist on `ensureBoard`; constants are imported
from one module; contract validates the shapes used by later tasks.

---

### R0.2 Atomic lock and supervisor lease primitives

**Depends:** R0.1

- [ ] Implement `bin/lib/lease.js` (or `supervisor-lease.js`) with:
  - `withDirLock(d, scope, fn, { ttlMs, owner })` using atomic `mkdir` for
    per-crew/per-lane locks; stale lock takeover via atomic rename to a
    unique stale path; reclaim only expired/dead own-host owners.
  - `acquireLease(d, { ownerId, pid, hostId, bootId, pidStartTime, ttlMs })`
    returning `{ acquired, owner, epoch, holder? }`; increments epoch from
    the replaced/expired owner.
  - `renewLease(d, owner)` and `releaseLease(d, owner)`; owner file atomic
    writes under `.crewbus/supervisor/lease/owner.json`.
  - `readLease(d)`, `leaseIsLive(d)`, `assertLeaseOwner(d, owner)`.
  - Lease directory rename takeover algorithm from spec §5.1.
- [ ] Use process identity (pid + start time) for same-host liveness, and
  expiry for unknown host.
- [ ] Reuse this utility for new per-crew/per-lane locks; do not duplicate
  read-then-write lock code.
- [ ] Tests (`test/crewbus.supervisor.mjs` or `test/crewbus.lease.mjs`):
  - two child processes race for lease, exactly one wins;
  - leader killed with SIGKILL, stale takeover after TTL (and immediate
    takeover for same-host dead pid if implemented);
  - two contenders stealing an expired lease, exactly one wins via rename;
  - renew updates expiry; lost lease detected; epoch increments;
  - per-lane lock serializes concurrent critical sections.

**Done when:** concurrent multi-process lease/lock tests are deterministic
and no operation can mutate after detecting lease loss.

---

### R0.3 Crew manifest and local runtime store

**Depends:** R0.1, R0.2

- [ ] Implement `bin/lib/crew-store.js`:
  - IDs/paths: `newCrewId()`, `crewManifestPath`, `crewRuntimePath`,
    `orchestratorRuntimePath`, `runPath`.
  - Manifest CRUD: create, read, list, update under per-crew lock, resolve
    (`completed|failed|stopped|needs_attention`), re-arm (`active`), adopt.
  - Strict manifest validation: known `kind`, known `state`/`desired`,
    harness in supported drivers, bounded policy numbers, no unknown
    required semantics, safe relative board paths, schema version handling.
    Corrupt/invalid manifests are quarantined (`.corrupt-<stamp>`) with a
    warning, never deleted silently.
  - Runtime CRUD for per-crew lanes and board-level orchestrator under
    lock; merge-safe updates; runtime rebuild fallback when file missing.
    Include `failureClass`, `quotaScope`, `quotaFailures`,
    `quotaBlockedUntil`, and phase `quota_blocked`.
  - Run journal CRUD: `writeRunIntent`, `finishRun`, list/get unresolved
    intents. Include `runId`, `crewId`, `lane`, `attempt`, `phase`, pid,
    timestamps, error, failure class, quota scope, prompt/log paths; the
    exact run log path is mandatory for later provider-failure
    classification.
  - Validate policy quota keys and optional `quotaScope` (1–64 chars from
    `[a-z0-9._:-]`) on orchestrator/worker specs; preserve/reject unknown
    fields per contract rules.
  - Runtime quota counters are separate from crash `respawns`; `attempts`
    remains the launch audit count.
  - Helpers for reading all active/orchestrated manifests and deriving
    board-level orchestrator desired state per spec §6.2.
- [ ] Add atomic write/quarantine behavior consistent with `store.js`
  conventions (`writeJson`, temp+rename).
- [ ] Tests:
  - create/update/resolve/re-arm/adopt round-trip;
  - invalid and corrupt JSON quarantine + warning;
  - concurrent manifest updates under lock lose no fields;
  - runtime missing fallback and epoch/version fields;
  - run intent lifecycle;
  - orchestrator desired calculation across `crew`, `orchestrator`,
    `pool`, `ad-hoc`, stopped/completed manifests.

**Done when:** manifests/runtime are the single source of truth consumed by
the planner/reconciler and can be inspected without the supervisor running.

---

### R0.4 Host/boot identity, run markers, and full launch spec capture

**Depends:** R0.3

- [ ] Add `bin/lib/host.js` (or helpers in `spawn.js`):
  - persistent installation id at `~/.crewbus/host-id` (random UUID),
    created atomically, overridable via `CREWBUS_HOST_ID` for tests;
  - `currentBootId()` with cached platform probes:
    Linux `/proc/sys/kernel/random/boot_id`; macOS `sysctl -n kern.boottime`
    (parse boot time); Windows `Win32_OperatingSystem.LastBootUpTime`
    (PowerShell, cached); fallback `null` when unavailable;
  - `newRunId()`.
- [ ] Pass launch metadata through `bootWorker` / `bootRespawnedWorker`
  (optional parameter object to preserve existing callers):
  - child env `CREWBUS_CREW_ID`, `CREWBUS_RUN_ID`;
  - agent record adds `crewId`, `runId`, `hostId`, `bootId`;
  - worker-session snapshot adds the full launch spec needed to reproduce:
    `keepEnv`, `allowEnv` (names only), `allowTools`, `maxTurns`, `auto`,
    `model`, `reasoning`, `cwd`, `worktree`, `branch`, `lifetime`,
    `budgetTokens`, `budgetMinutes`, `deadlineAt`, `quotaScope`;
  - log boot header includes `runId` and `crewId`; run result records the
    exact log path and launch spec needed by the provider classifier;
  - preserve existing behavior/fields when metadata is absent.
- [ ] Write run intent/result records around managed launches through a
  shared helper; existing direct CLI paths can opt in after R1.5.
- [ ] Update `provisionOrchestrator`/orchestrator provenance so
  orchestrator launches can carry `crewId`/`runId`/host markers too.
- [ ] Tests:
  - host id persists across calls and can be overridden;
  - boot id probe returns string/null without throwing on unsupported OS;
  - env markers and agent/worker-session fields present on managed boot;
  - legacy boot tests still pass with no extra env requirements;
  - log header includes run marker.

**Done when:** any launched lane can be attributed to a crew/run/host/boot
and reconstructed from its persisted spec.

---

### R0.5 Process identity, safe tree kill, and lane observation helpers

**Depends:** R0.4

- [ ] Extend liveness helpers (in `bin/lib/spawn.js` or new `bin/lib/process.js`):
  - `processIdentity(pid)` combining pid, start time, cached;
  - boot-id-aware stale detection: recorded bootId != current bootId =>
    definitely dead, never kill;
  - keep existing skwr (120 s) start-time guard; preserve `isPidStale`
    compatibility for tests/callers;
  - build a pure `laneObservation(d, manifest, lane, runtime, now)` helper
    returning process liveness, stale/recycled flag, boot mismatch, reply
    detected (non-checkpoint), budget/deadline exceeded, and log idle stats.
- [ ] Implement `killLaneProcess(pid, { hostId, bootId, startedAt })`:
  - never kill if host/boot/start identity mismatches or stale;
  - POSIX: process-group signal when launched detached, fallback TERM/KILL
    with verification; Windows: `taskkill /PID <pid> /T /F` with verify;
  - factor shared verification logic from `killWorkers` and reuse it there.
- [ ] Replace/augment `killWorkers` to use safe tree kill without changing
  its result semantics (`killed`, `already-exited`, `pid-stale`, etc.).
- [ ] Tests:
  - unit tests for boot mismatch and stale pid (including a live process
    with mismatched boot id is not killed);
  - shim process tree killed on POSIX and Windows-compatible path (run
    platform-appropriate test);
  - budget/deadline observation;
  - checkpoint does not count as completion reply.

**Done when:** classification inputs are reliable and supervisor/CLI kills
cannot hit unrelated pids or leave harness children behind.

---

### R0.6 Provider-failure classifier, reset parsing, and shared pause store

**Depends:** R0.2, R0.4

- [ ] Implement pure `bin/lib/provider-errors.js`:
  - `classifyProviderFailure({ harness, logPath, logText?, observedAt, tz,
    launchSpec, readTailBytes? })` returning no match or normalized
    `{ class, code?, retryable, resetAt?, resetSource?, retryAfterMs?,
    message, manualRequired? }` per spec §6.4.2.
  - Classes: `usage_limit`, `quota_exhausted`, `auth_error`,
    `configuration_error`, `session_error`, `provider_transient`,
    `unknown_crash`. Precedence: explicit provider quota code/message, then
    HTTP status, then error envelope/shape. A 403 carrying a quota code is
    quota, not auth; 402/credits/balance/billing/admin cap without reset is
    `quota_exhausted`; 408/425/5xx/network/stream drop is
    `provider_transient`; bare 429/usage-limit envelope is `usage_limit`.
  - Per-harness terminal extractors for structured streams (opencode,
    claude, codex, grok, qwen, deepseek) and bounded plain stderr/stdout
    (antigravity, cursor, all harnesses): only explicit terminal error
    fields/events or error-shaped lines. Never classify assistant text,
    tool output, task prose, or arbitrary log content.
  - Read only a bounded tail (default 64 KiB) after the last boot/restart
    marker of the exact run log; cap line/message size; handle malformed
    JSON, truncated lines, and missing files without throwing. Missing/
    ambiguous evidence returns no match (`unknown_crash` policy).
  - Parse reset times in confidence order: ISO-8601 with `Z`/offset; epoch
    seconds/ms from structured fields; structured `Retry-After` seconds or
    HTTP-date; Go duration fields (`retryDelay`, `quotaResetDelay`);
    relative text (`Resets in 4m42s`, `retry after 30s`); explicit
    harness clock forms (Codex `Try again at [Mon D, YYYY ]h:mm AM/PM`)
    resolved in run `TZ`/host timezone, minute precision rounded up to the
    next minute, timezone-less forms rejected if no TZ can be resolved.
  - Multiple exhausted windows: choose the latest valid future reset.
    Reject resets at/before `observedAt`, invalid values, and reset values
    that would schedule an immediate retry. Caller enforces
    `maxQuotaWaitMs` as `reset_too_far`.
  - Sanitize stored/displayed `message`: strip URL userinfo/query/hash,
    redact bearer/token-like strings, strip control chars, bound length;
    never include raw log excerpts/credentials.
- [ ] Implement pure scheduling helpers (in `provider-limits.js` or
  `supervisor-plan.js`):
  - `resolveQuotaScope(spec)` per spec §6.4.3 table (explicit label,
    model provider prefix, harness default, `harness:<driver>`), validate
    explicit labels `[a-z0-9._:-]{1,64}`;
  - `quotaFailureTransition({ laneState, policy, now, scopePause })`
    implementing counter increment, `quotaAutoResume`/
    `respectProviderLimits`, `maxQuotaFailures`, reset+grace vs opaque
    `[2m,5m,15m]` schedule, reset-too-far and budget/deadline stop;
  - `deterministicJitter(scope, lane, resetAt, maxMs)` stable hash to
    `0..maxMs` (orchestrator uses no jitter per spec).
- [ ] Implement `bin/lib/provider-limits.js` shared pause store at
  `.crewbus/supervisor/provider-limits.json`:
  - `readProviderLimits(d)`, `withProviderLimitLock(d, scope, fn)` using
    hashed lock name `.crewbus/locks/provider-<sha256>` (validated/hash
    scope, no path traversal), atomic temp+rename writes;
  - `mergeProviderLimitFailure(d, event)`: max-merge `pausedUntil`,
    automatic never clears `manual_block`, shorter reset never shortens
    existing pause; create `manual_block` for hard quota/too-far resets;
  - `isScopePaused(d, scope, now)` (expired automatic pauses ignored),
    `pruneExpiredLimits(d)`, `listProviderLimits(d)`,
    `clearProviderLimit(d, scope, { reason, by })`, blocked-lane query;
  - validate loaded file shape/size; quota-bearing scopes beyond
    `maxQuotaWaitMs` from now become `reset_too_far` manual block with
    warning; corrupt files are quarantined (`.corrupt-<stamp>`) and treated
    as no pause with a warning, never crash/loop;
  - pause state is local-only: include nothing from it in sync, export,
    backup, status secrets, or audit raw messages.
- [ ] Add fixtures under `test/fixtures/provider-errors/` (small synthetic
  terminal log excerpts, no real credentials/prompts) covering:
  - every supported harness's quota/auth/config/session/transient shapes;
  - Claude 429 result error + reset metadata, OpenCode 429/402/structured
    retry + `Resets at <ISO>`, Codex snapshot/local-time `Try again at`,
    Antigravity `quotaResetTimeStamp`/`quotaResetDelay`/`Resets in`,
    generic plain stderr HTTP 429/5xx;
  - multiple windows (latest wins), past/expired/invalid reset, epoch
    sec/ms, `Retry-After` seconds/date, Go durations, timezone-less reject,
    minute rounding, huge/truncated input, assistant/tool/task text ignored,
    URL/token redaction, 403 quota-code precedence over auth.
- [ ] Tests:
  - deterministic classifier output for frozen clock/TZ and identical
    inputs;
  - scheduler boundaries: failures 1–4, cap, healthy reset, reset+grace+
    jitter, opaque schedule, reset-too-far, budget expiry during wait;
  - pause-store merge/max/manual-block/clear/expiry/concurrency/corrupt
    quarantine/oversized pause/clock-jump validation; scope clear leaves
    lane runtime cleanup to supervisor/CLI helpers per R1.3/R1.4;
  - scope resolution table and invalid explicit labels;
  - no pause/sync/export leaks of raw messages or log contents.

**Done when:** classification, reset scheduling, and shared pause state are
pure/shared zero-dependency helpers with fixture coverage, ready for the
planner, reconciler, and all launch paths to call without duplicating quota
logic.

---

## Phase 1 — Deterministic supervisor core

### R1.1 Pure lifecycle planner

**Depends:** R0.5, R0.6

- [ ] Implement `bin/lib/supervisor-plan.js` as pure function(s):
  `planReconcile({ manifests, runtimes, orchestratorRuntime, laneSnapshots, activeLeases, providerLimits, now })`
  returning `{ laneUpdates, manifestUpdates, providerLimitUpdates?, actions, orchestratorAction }`.
- [ ] Encode all classification and transition rules from spec §6/§7:
  - statuses: pending, launching, running, exited, completed, stopped,
    exhausted, needs_attention, uncertain, quota_blocked;
  - oneshot reply => completed; persistent reply does not terminate;
  - stopped/completed manifest or stopped lane => no respawn;
  - budget/deadline => exhausted, no respawn (including while waiting in
    `quota_blocked`; wall-clock budget is never frozen during a pause);
  - dead active lane => respawn if attempts/backoff/policy allow;
  - live matching lane => adopt/running, no action; an active provider pause
    never kills or pauses a live lane;
  - live stale/recycled/boot-mismatched pid => dead + never kill;
  - backoff timing from `[5s,30s,120s]`; cap `maxLaneRespawns`,
    `maxTotalRespawns`; healthy uptime resets consecutive crash counter and
    `quotaFailures`;
  - provider failure transitions per spec §6.4: hard/permanent classes =>
    `needs_attention`; `usage_limit` => `quota_blocked` with separate
    `quotaFailures`, max-merged shared scope pause, future reset+grace+
    deterministic jitter or opaque 2/5/15-minute fallback; cap at
    `maxQuotaFailures`; reset beyond `maxQuotaWaitMs` => manual block;
    `quotaAutoResume:false`/respectProviderLimits rules;
  - launch eligibility for all lanes/orchestrator/pool skips any scope with
    active pause/manual block; extended pause reschedules blocked lanes;
    pause refusal never consumes crash attempts/respawns;
  - orchestrator desired from active managed manifests + override; restart
    from persisted spec; stop on no active crews; cap/backoff/budget;
    orchestrator quota failure shares pause and resumes without consuming
    `orchestratorMaxRestarts`;
  - pool queue: launch up to `pool.size`, skip paused scopes while
    preserving queue order, completed/exited frees capacity, no same-name
    respawn, finish when all done;
  - unresolved run intent => uncertain grace rule;
  - errors bubble as `needs_attention` after caps.
- [ ] Return deterministic action list with reasons/audit metadata, and no
  board IO (testable with fake clocks).
- [ ] Tests covering every row of the spec failure/classification matrix,
  backoff boundary, caps, healthy reset, budgets, persistent vs oneshot,
  multiple crews and orchestrator sharing, pool concurrency, and every quota
  transition (reset, opaque fallback, cap, manual block, pause extension,
  different scopes, budget expiry while blocked).

**Done when:** planner tests fully cover decisions; reconciler contains no
business rules beyond executing planned actions.

---

### R1.2 Managed prompts and rehydration builders

**Depends:** R0.4, R0.6

- [ ] Update `buildOrchestratorPrompt` with `managed` option (default false
  for legacy behavior/tests):
  - managed text: supervisor owns liveness/auto-respawn and provider-limit
    pauses; inspect with `crewbus supervisor status`/`supervisor limits`;
    do not race respawns, do not spawn/respawn against a paused scope, and
    treat `quota_blocked` lanes as waiting rather than dead; include
    `crewId`; exit instructions require `crewbus supervisor complete --from
    orchestrator --crew <id> ...` for each finished crew.
- [ ] Add pure builders (in `bin/lib/spawn.js` or
  `bin/lib/supervisor-prompts.js`):
  - `buildOrchestratorRehydrationPrompt({ crews, lanes, pendingApprovals,
    providerLimits, cwd, root, supervisorActive })` — bounded, contains
    active crew ids, missions, rosters/brief ids, open lanes/checkpoints,
    token-file path, supervisor behavior, paused scopes with reset/next
    times, completion command;
  - `buildOrchestratorCatchupBrief(...)` for session-resume restarts;
  - `buildWorkerRehydrationPrompt({ manifest, worker, checkpoints })` for
    fresh fallback when original prompt file is missing (reboot after prune,
    cross-host failover); includes original mission, brief id, reply target,
    checkpoint source.
- [ ] Ensure prompts do not include secrets or huge transcripts; cap lists
  and reference paths/board reads instead.
- [ ] Tests:
  - existing orchestrator prompt assertions remain valid for default mode;
  - managed prompt mentions supervisor authority, complete command, and
    provider-pause/do-not-bypass guidance;
  - rehydration prompt includes active crews/lanes and provider pause
    summary but stays bounded (no raw failure messages/transcripts);
  - worker rehydration prompt preserves reply thread id and scope.

**Done when:** fresh and resumed restarts both produce actionable prompts
without relying on a previous process's memory.

---

### R1.3 Reconciler execution engine

**Depends:** R0.3, R0.5, R0.6, R1.1, R1.2

- [ ] Implement `bin/lib/supervisor.js`:
  - `reconcileOnce(d, supervisorCtx)`:
    1. assert/hold lease; load manifests/runtime/run intents/provider-limit
       pauses; validate/quarantine corrupt state;
    2. observe live lanes + orchestrator; adopt matching live processes;
       for newly dead unreplied lanes (never live ones), classify the exact
       recorded run log via shared classifier and max-merge provider pause
       updates under per-scope lock before planning;
    3. call planner; apply manifest/runtime/pause updates under locks;
    4. execute actions with lease re-check before each;
  - worker action executor:
    - take per-lane lock, re-read state and shared pause, confirm no live
      matching lane; refuse/defer without consuming attempt if scope is
      paused;
    - write run intent with `quotaScope` and exact log path;
    - call shared boot helper: `bootRespawnedWorker` when session resume
      applies, else fresh/rehydrated boot with stored spec/model/reasoning/
      env allowlist/cwd/branch/worktree/budget;
    - record result/runtime/agent/session updates; on failure record
      error/backoff.
  - orchestrator action executor:
    - board singleton lock + lease check;
    - resume via existing respawn path when session id captured and harness
      supports resume; otherwise fresh boot with rehydration prompt;
    - preserve original boot spec and budget clock across restart;
    - respect desired-stopped override and restart caps.
  - pool action executor: launch queued worker via boot helper, skip and
    preserve order for paused scopes, mirror `pool-state` compatibility
    fields.
  - stop/kill actions: use `killLaneProcess`; mark stopped, never kill
    stale/unrelated pid.
  - run-intent recovery (`uncertain` state, grace window, evidence check);
  - journal append + bounded rotation; audit chain record for state-changing
    actions (actor `orchestrator`, `data.by = "supervisor"`); never log
    secrets/env values.
  - lease-loss handling: abort actions immediately, write no runtime
    mutations.
- [ ] `writeStatus(d)` building the `status --json` snapshot from
  manifests/runtime/agents + provider limits + service metadata (without
  mutating state), including `providerLimits` and per-lane quota fields.
- [ ] Tests using sleeping/failing harness shims and temp boards:
  - dead worker respawn, new pid, preserved model/reasoning/env spec/run
    marker, attempt increment, backoff respected;
  - live matching worker adopted, no duplicate spawn;
  - reply -> completed, no respawn; manual stop -> no respawn; budget ->
    exhausted no respawn;
  - orchestrator crash -> restart with active crew context; no restart
    after all crews complete; cap -> needs_attention;
  - failed launch -> backoff/error/cap;
  - provider pause refusal defers without consuming attempt; extended pause
    reschedules; clear-limit resumes eligibility on next tick;
  - journal/audit contents contain no token/env values or raw provider log
    text.

**Done when:** supervisor can drive worker/orchestrator/pool lifecycle
end-to-end from manifests in tests without the CLI daemon loop.

---

### R1.4 Supervisor CLI, run loop, and env-file

**Depends:** R1.3, R0.2

- [ ] Add CLI commands to `bin/crewbus.js` dispatch and help/USAGE:
  - `supervisor run [--board] [--interval] [--once] [--env-file] [--json]`
  - `supervisor status [--board] [--json]`
  - `supervisor complete --from orchestrator --crew <id> [--summary]`
  - `supervisor stop --crew <id> [--keep-running] [--reason]`
  - `supervisor resume --crew <id>`
  - `supervisor adopt --crew <id>`
  - `supervisor limits [--board] [--json]`
  - `supervisor clear-limit --scope <key> [--reason "..."]`
  - `supervisor install|uninstall` placeholders wired in Phase 2.
- [ ] `run` loop:
  - load optional env-file before reconcile (parse comments/blank/quotes,
    no expansion, values override inherited env; reject invalid lines;
    never echo values);
  - acquire lease; leader loop ticks at interval (default 1000 ms), renew
    every 5 s with TTL 15 s; signal handlers release lease and exit;
  - follower mode when another live leader exists: log once, poll, become
    leader if released/expired; `--once` fails clearly if lease held;
  - top-level try/catch: log, continue loop; no tight crash loops on bad
    manifest/files.
  - `--json` maybe emits journal/status lines; define deterministic event
    output for tests.
- [ ] Add `supervise` RBAC action in `bin/lib/identity.js` (orchestrator
  only); wire `complete` token/role check and artifact/manifest resolution.
  `stop`/`resume`/`adopt` token-check when `--from` is supplied.
  `clear-limit` is local-operator-only and rejects `--from` remote/
  orchestrator requests; `resume` resets lane crash/quota counters but does
  not clear a provider pause; `clear-limit` audits the operator action,
  clears the scope pause/manual block, and resets `quotaFailures`,
  `quotaBlockedUntil`, and `nextAttemptAt` for non-terminal lanes blocked
  by that scope without re-arming terminal `needs_attention` lanes.
- [ ] `status` human and JSON output per spec §9.2, exit 0 even when nothing
  installed/active (report clearly); error only on unreadable board. Include
  quota phase/fields and paused scope reset/next times; `limits` is
  read-only and prunes nothing; `clear-limit` requires `--scope` and shows
  cleared scope/reason.
- [ ] Tests:
  - CLI run `--once` drives worker respawn end-to-end with shims;
  - env-file parsing/override/redaction and invalid line failure;
  - signals release lease; follower takes over after leader SIGKILL;
  - `complete` requires orchestrator token, marks manifest resolved, stops
    future respawns; worker token rejected;
  - stop with/without keep-running, resume resets counters and re-arms;
  - adopt flips ad-hoc manifest;
  - limits human/JSON shows reset/manual block; clear-limit works locally,
    refuses `--from`/token bypass, requires scope, clears non-terminal
    blocked lane retry state so it can retry next reconcile, does not re-arm
    a `needs_attention` lane, and resume alone leaves the pause active.

**Done when:** a user can run `crewbus supervisor run --once` / daemon
manually and observe/recover a crew end-to-end.

---

### R1.5 Launch path integration

**Depends:** R1.3, R1.4

- [ ] Shared launch integration helper (e.g. `bootManagedLane`) used by all
  boot paths; writes intents/results and updates manifests/runtime.
- [ ] Add shared provider-limit launch gate used by every local/remote boot
  path: resolve `quotaScope`, check pause store under scope lock before
  writing run intent; active pause/manual block returns refusal with scope,
  reset/manual-block reason, and guidance; no run record/attempt consumed.
  Support local-operator `--ignore-limit-pause` for one requested manual
  lane launch (spawn/respawn/launch, or one pool lane without opening the
  queue), never accepted from remote web/relay/API or orchestrator-token
  actions. Stamp `quotaScope` in launch specs,
  agent/worker-session snapshots, and run records.
- [ ] `spawn` (`bin/crewbus.js`):
  - create `crew` manifest for workers; create `orchestrator` manifest for
    `--count 0` revive; include policy, mission, orchestrator/worker specs;
  - pass managed prompt and ids to boot helpers; record run metadata;
  - keep direct boot immediate; supervisor adopts afterwards;
  - handle partial CLI failure (manifest active; supervisor can launch
    missing lanes later);
  - refuse/defer paused scopes with guidance; local `--ignore-limit-pause`
    applies only to this invocation and does not clear pause state.
- [ ] `launch` + local web `/api/launch` (`bin/lib/web.js`):
  - route through same helper; create/update manifest;
  - dry-run remains side-effect free (no manifest writes or gate mutation);
  - respect provider pause gate; remote callers cannot pass bypass;
  - contracts updated only if request/response changes.
- [ ] `provisionOrchestrator` single-flight lock:
  - wrap check+standing+boot in shared orchestrator lane lock (for legacy
    and managed paths);
  - avoid duplicate under concurrent spawn/CLI/supervisor tests.
- [ ] `respawn` (`bin/crewbus.js`):
  - refuse stopped/completed managed crew with resume guidance;
  - lock lane, record managed run, reset lane retry state, update runtime;
  - refuse paused scope unless local `--ignore-limit-pause`; manual
    respawn resets lane quota failures but leaves scope manual blocks;
  - legacy non-manifest behavior unchanged.
- [ ] `spawn-kill` / `stop`:
  - mark affected lanes/crews stopped; kill via safe tree helper;
  - orchestrator target sets desired-stopped override + warning;
  - `--all` resolves active manifests stopped so supervisor does not
    resurrect.
- [ ] Remote paths:
  - local relay/web launch creates appropriate manifest (`crew` for
    orchestrated launch, `ad-hoc` managed:false for worker-only spawns);
  - crew dispatch/remote spawn workers preserve ad-hoc manifest identity;
  - no remote request can mark secret/env values, bypass validation, or
    bypass provider-limit pauses (including web/relay launch).
- [ ] Tests:
  - CLI spawn dry-run writes no manifest; live spawn writes manifest with
    full specs and managed prompt; supervisor adopts/restarts;
  - concurrent `spawn` + `supervisor run` never double-boots orchestrator
    or a worker;
  - `spawn --count 0` revive manifest recovers orchestrator;
  - web local/relay launch and remote `/api/spawn` manifest behavior;
  - respawn/kill state changes respected by planner;
  - launch gate refuses paused scopes for spawn/respawn/launch/remote with
    no run intent/attempt; local one-shot bypass works and is audited/
    warned; pause remains active after bypass;
  - existing smoke/launch/web-launch/harness/opencode-respawn tests pass.

**Done when:** every local boot path is discoverable by manifests and
managed safely without changing legacy behavior when no supervisor runs.

---

### R1.6 Pool integration

**Depends:** R1.5

- [ ] `pool` creates `kind:"pool"` manifest (queue, poolSize, specs,
  idByName, poolId) and mirrors `pool-state`; `pool-resume` uses same.
- [ ] Supervisor pool executor implements existing pool semantics
  (max concurrency, ordered queue, free slot on exit/completion, no
  same-name auto-respawn, done when all queue lanes done, `finishedAt`
  equivalent resolution). Skip lanes whose resolved `quotaScope` is paused
  without reordering the queue; launch other scopes, reschedule when pause
  expires, and never count a pause deferral as a crash respawn.
- [ ] Foreground no-supervisor loop: classify dead pool workers from exact
  run logs, max-merge shared pauses under scope lock, honor pauses when
  launching queue/retries, wake at next pause deadline, and avoid tight
  retry loops.
- [ ] Delegation:
  - if live supervisor leader exists, `pool`/`pool-resume` write manifest
    desired state and yield (do not run competing foreground loop);
  - if no leader, foreground loop continues as today, updates runtime and
    manifest, and checks for a live supervisor lease each tick; if one
    appears, yield cleanly, release pool lock, print handoff.
  - plan for pool created before manifest feature (legacy pool-state only)
    remains supported; supervisor can optionally adopt if queue data
    complete, otherwise leaves it to `pool-resume`.
- [ ] `pool-status` includes supervisor phase/state if manifest exists.
- [ ] Tests:
  - no supervisor: existing pool/pool-resume tests unchanged;
  - supervisor active: pool launches up to poolSize, advances queue,
    completes manifest; pool-resume delegates;
  - foreground pool yields when supervisor starts;
  - simulated reboot mid-pool resumes remaining queue once;
  - paused scope defers only its queued lanes (order preserved), other
    scopes continue; foreground pool classifies a reset-less quota exit and
    follows 2/5/15-minute fallback without consuming crash respawns;
  - legacy pool-state compatibility.

**Done when:** pools no longer depend on a foreground process surviving;
legacy no-supervisor behavior is unchanged.

---

### R1.7 Provider-limit recovery end-to-end and race coverage

**Depends:** R0.6, R1.3, R1.5, R1.6

- [ ] Wire provider-failure classification, pause store, quota transitions,
  and launch gates through every managed/legacy path without duplicating
  rules:
  - dead lane/orchestrator classification uses the run record's exact log
    path and launch spec; live lanes are never classified/killed;
  - max-merge pause updates happen before planning/launch decisions, under
    per-scope lock; launch checks under lane lock see existing pauses;
  - budget/deadline expiry moves `quota_blocked` lanes to
    `exhausted`/`needs_attention` without unfreezing the wall-clock
    budget;
  - healthy run of `healthyResetMs` resets `quotaFailures` and crash
    counters; a repeated immediate failure after reset still reaches cap;
  - manual controls (`clear-limit`, `resume`, manual `respawn`,
    `--ignore-limit-pause`) preserve their exact narrow semantics and audit
    records.
- [ ] End-to-end tests with fixture/failing harness shims and fake clocks
  (extend `test/crewbus.supervisor.mjs` or new `quota-recovery` suite):
  - 5-hour-style usage-limit exit with ISO reset: worker enters
    `quota_blocked`, supervisor does no retry before reset+grace+jitter,
    retries once after, crash respawn counters untouched; restarting
    supervisor and simulated reboot during the pause also wait;
  - reset-less usage-limit: shared pause extends and retries at 2, 5, 15 min,
    fourth failure -> `needs_attention`; no tight loop;
  - two lanes same scope fail same window: one shared pause max-merged,
    shorter reset ignored, deterministic jitter staggers retries; second
    lane on different scope keeps running; live lane in paused scope not
    killed;
  - orchestrator quota failure shares pause and resumes after reset without
    consuming `orchestratorMaxRestarts`; hard quota/auth/config orchestrator
    failures -> `needs_attention`, no restart loop;
  - 402/credits -> scope `manual_block` + lane `needs_attention`; reset
    beyond 7 days -> `reset_too_far` manual block; `clear-limit` + `resume`
    recovers; `resume` alone does not clear pause; wrong/early reset retry
    advances quota failures;
  - permanent auth/config/session failures -> `needs_attention` with class
    and session fresh hint; transient 5xx/network stays on bounded crash
    backoff; classifier ignores quota-looking assistant/tool/task text;
  - budget/deadline expires during quota wait -> exhausted/needs_attention
    with no retry; `quotaAutoResume:false` records pause but does not
    schedule auto retry; `respectProviderLimits:false` leaves that crew on
    legacy behavior without opening pauses for other crews;
  - concurrent CLI spawn/respawn/remote launch vs supervisor quota pause
    update: gate refuses/defer and no duplicate/attempt consumption; local
    `--ignore-limit-pause` forces one launch only.
- [ ] Update spec if implementation reveals an ambiguity; keep all defaults
  in one module and summary in spec §7.

**Done when:** all quota acceptance criteria in spec §14 (9–14) have
automated end-to-end coverage and no path can spin or bypass a shared pause
except the explicit local one-shot override.

---

## Phase 2 — Native OS service and reboot recovery

### R2.1 Service backend and renderers

**Depends:** R1.4

- [ ] Implement `bin/lib/service.js`:
  - canonical board path + service id (short hash, Windows path
    normalization/case);
  - `serviceMetaPath`, deterministic labels/units/task names;
  - backend interface: `install`, `uninstall`, `status`, `start`, `stop`
    (or equivalent) with injectable command runner for tests;
  - pure renderers:
    - Linux systemd user/system unit (absolute Node/CLI, board, optional
      env-file, captured PATH/`Environment`, `Restart=always`,
      `RestartSec=2`, `KillMode=process`, `WantedBy=default.target` or
      `multi-user.target`; correct escaping);
    - macOS launchd LaunchAgent/LaunchDaemon plist (ProgramArguments array,
      `RunAtLoad`, `KeepAlive`, `ThrottleInterval`, stdout/stderr paths,
      PATH env, optional env-file arg; valid XML escaping);
    - Windows Scheduled Task XML + generated `.cmd` wrapper (node/cli
      absolute paths, board, env-file, captured PATH, quoting with spaces
      and `&`; `AtLogOn`/`AtStartup`; restart-on-failure; no execution time
      limit; battery restrictions disabled; wrapper path under
      `%LOCALAPPDATA%\crewbus\supervisor\`; system scope path/metadata).
- [ ] Service definitions must never contain secret env values.
- [ ] Tests (`test/crewbus.supervisor-service.mjs`):
  - snapshot/structural checks for each renderer with spaces/unicode/`&`
    in board path;
  - idempotent service id/artifact naming;
  - XML/plist parse checks where possible (or strict escaping assertions);
  - injected install/uninstall/status flows for each backend;
  - no token/env secret appears in rendered artifacts.

**Done when:** generated artifacts for all OSes are inspectable and safe
without invoking real service managers.

---

### R2.2 `supervisor install|uninstall` and service status

**Depends:** R2.1, R1.4

- [ ] Wire `supervisor install`:
  - default user scope; `--scope system` requires elevation and warns about
    service-account credentials/workspace;
  - `--env-file` must exist/readable unless `--allow-missing-env-file`;
    validate parsing; warn POSIX permissions broader than 0600;
  - write only metadata `.crewbus/supervisor/service.json` (no secrets);
  - Linux: write unit, `systemctl --user daemon-reload`, enable; optionally
    attempt `loginctl enable-linger` (report failure/needed command);
    system scope uses systemctl.
  - macOS: write plist to LaunchAgents/LaunchDaemons, `launchctl bootstrap`
    (gui/<uid> or system), enable/start.
  - Windows: write wrapper + Task Scheduler task from XML via PowerShell
    ScheduledTasks/schtasks, start unless `--no-start`.
  - support `--dry-run` (print planned actions nothing changed) and
    `--print-only` (print artifacts only); idempotent re-install updates
    artifact then reloads.
- [ ] Wire `supervisor uninstall`:
  - stop and remove the supervisor's task/unit/plist + wrapper + metadata;
    do not kill crew processes (they continue unsupervised unless separately
    stopped); print that warning.
  - fail gracefully if already absent.
- [ ] Wire `supervisor status` to include installed/scope/serviceId/running
  state from OS manager + lease.
- [ ] Tests with fake runners; explicit real-command smoke only when
  service manager is present and test opts in (never mutate CI host by
  default).
- [ ] Manual documentation steps for all three OSes (see below).

**Done when:** `install` produces an idempotent autostart/crash-restart
service on each supported OS and `status`/`uninstall` report accurately.

---

### R2.3 Reboot/startup reconciliation and simulated reboot tests

**Depends:** R1.5, R1.6, R2.2

- [ ] Ensure startup path needs no in-memory state: manifests + runtime +
  run intents + provider-limits + harness sessions only; old pid/boot
  mismatch treated dead; unrelated live pid never killed.
- [ ] Startup log summary: supervisor epoch, adopted lanes, planned
  restarts, active provider pauses, needs-attention lanes.
- [ ] Verify orchestrator boots/resumes after reboot with active crew
  rehydration; workers respawn with session resume or fresh fallback
  (original prompt file if present, rebuilt prompt if absent).
- [ ] Verify completed/stopped/budget-exhausted lanes are not relaunched;
  active pool resumes queue without duplicates; lanes in `quota_blocked`
  remain waiting while their persisted scope pause is active (no early
  launch from local wall-clock reset), and become eligible at reset+grace+
  jitter.
- [ ] Add automated simulated-reboot test:
  - create crews/manifests/runtime with dead/stale pids including a live
    process reusing an old pid and mismatched boot id;
  - run new supervisor process (`--once`/daemon) on same board;
  - assert desired lanes relaunched, unrelated pid untouched, terminal
    lanes untouched, attempt counts preserved;
  - include an active shared provider pause in persisted state and assert
    paused lanes are not launched early after reboot while other scopes are;
    include an expired pause and assert normal retry proceeds.
- [ ] Add manual real-reboot checklist to docs/release notes (Linux user
  with linger, macOS agent/daemon, Windows user/system).

**Done when:** simulated reboot test passes and OS service startup executes
the same reconciliation path.

---

### R2.4 Service env-file runtime

**Depends:** R1.4, R2.2

- [ ] Finalize env-file loader (`bin/lib/env-file.js` or in supervisor):
  - parse `KEY=VALUE`, comments/blank, optional single/double quotes, no
    shell expansion, validate key names, duplicate last-wins;
  - clear errors with line number but never echo values;
  - apply before reconcile and spawn; overrides inherited env for keys
    present;
  - check file permissions on POSIX and warn (not fail unless unreadable).
- [ ] `supervisor run --env-file` supports relative-to-cwd or absolute
  path; service stores absolute.
- [ ] Tests: parsing, quotes, comments, duplicate keys, invalid line,
  override behavior, secret not echoed in errors/status/journal; install
  validation and 0600 warning.

**Done when:** services can receive harness credentials without writing
them into board state or service definitions.

---

## Phase 3 — Hardening, operations, and release

### R3.1 Fault injection and race hardening

**Depends:** R1.5, R1.6, R2.3

- [ ] Add test-only deterministic failpoints (guarded by explicit env var;
  no production default behavior) for:
  - crash after run intent before spawn;
  - crash after spawn before result write;
  - crash during manifest write (corrupt/partial file handling);
  - lease renewal delayed/lost.
- [ ] Add automated tests (extend `test/fault-injection.mjs` or new suite):
  - supervisor crash + restart adopts live lanes, no duplicate, resumes
    pending backoff;
  - concurrent CLI spawn vs supervisor reconcile vs second supervisor
    leader election;
  - corrupt manifest quarantine does not stop other crews;
  - unresolved intent enters uncertain, resolves via marker or retries
    after grace;
  - lease loss aborts in-flight mutation before next action;
  - rapid harness failures hit backoff/cap then needs_attention without
    tight loop;
  - concurrent same-scope quota failures from two lanes/supervisor/CLI
    update max-merge under scope lock without lost resets or duplicate
    launches; launch gate vs pause update race decides once, never loops;
  - supervisor kill during an active provider pause + restart does not
    launch early; corrupt/oversized pause file quarantines with warning and
    does not crash or spin; expired/early reset retry advances failures.
- [ ] Audit spawn/respawn/pool paths for remaining check-then-act races and
  move under shared lane locks; cover provider-limit gate and pause update
  lock ordering (lane then scope, never reverse).
- [ ] Tests for `bootWorker` failure paths: missing binary, invalid cwd,
  env/overlay errors leave consistent manifest/runtime.

**Done when:** fault-injection suite demonstrates bounded, observable
recovery with no duplicate active lanes or resurrection of terminal lanes.

---

### R3.2 Observability, doctor, storage, and integration surfaces

**Depends:** R1.5, R2.2

- [ ] `supervisor status` human output: leader/follower, lease expiry,
  active crews, per-lane phase/pid/attempts/next retry/error plus failure
  class/quota scope/quota failures/quota block time, orchestrator state,
  active/manual-blocked provider pauses with reset or reason, corrupt-
  manifest/pause warnings.
- [ ] `supervisor limits`: human/JSON read-only scope list, last sanitized
  failure, blocked lanes, expired automatic pause reporting.
- [ ] `doctor`: check supervisor service installed/enabled where
  applicable, live lease heartbeat freshness, active crews without live
  supervisor, `needs_attention` lanes, active/manual-blocked provider
  pauses with `clear-limit` guidance (scope, reset/reason), expired pause
  awaiting reconcile, missing/insecure env file, MITM-free no-secret output.
- [ ] `spawn-status`/`spawn-status --json`: add managed fields (`crewId`,
  `supervisorPhase`, `respawns`, `nextAttemptAt`, `failureClass`,
  `quotaScope`, `quotaFailures`, `quotaBlockedUntil`) without breaking
  existing fields.
- [ ] `storage`: count `crews/` + `supervisor/` including
  `provider-limits.json`; prune/rotation must never delete active
  manifests/lease/pause state; bound supervisor journal/runs retention
  (e.g. rotate/keep recent runs) without losing active intents.
- [ ] Board export/import: include `crews/` manifests (no supervisor
  runtime/service/pause files/secrets); import validates manifests;
  document; ensure `provider-limits.json` never enters backups/exports.
- [ ] Optional read-only web endpoint/dashboard summary for supervisor
  status including `providerLimits`; do not add control actions in v1.
- [ ] Tests for CLI JSON shape, doctor messages, export/import round-trip,
  storage/prune safety, backward-compatible spawn-status fields.

**Done when:** operators can see why every lane is or isn't running, and
doctor/web/CLI reflect supervisor state without leaking secrets.

---

### R3.3 Security, validation, and safety review

**Depends:** R1.5, R2.2, R3.2

- [ ] Manifest validation review: bounds on strings/arrays/policy numbers,
  harness whitelist, safe path checks (board-relative allowed, no escapes),
  reject/sanitize `cmd`/unexpected fields, reject unknown contract version
  safely (quarantine warning).
- [ ] Ensure env values/tokens never appear in manifests, runtime, run
  journal, status, logs, audit chain, service artifacts, or error strings.
- [ ] Verify process-kill guards: host/boot/start-time mismatch never kills;
  stale takeover never kills live unrelated process; Windows tree kill only
  for verified lane pid.
- [ ] Verify service artifact permissions and quoting; system-scope warning
  about credentials/permissions; env-file modes/ACL guidance.
- [ ] Verify token/RBAC for `supervisor complete`, `stop`, `resume`,
  `adopt`; worker role cannot resolve crews; local operator trust path
  documented; `clear-limit` and `--ignore-limit-pause` are local-operator
  only and rejected for remote/orchestrator-token requests.
- [ ] Review provider-failure/pause security: `provider-limits.json` and
  status/audit contain no secrets/raw transcripts/unbounded messages; scope
  labels validate and lock filenames hash (no path traversal); classifier
  treats logs as untrusted bounded input without execution/crash; pause
  files are excluded from sync/export/backup; no credential/usage API probes
  are invoked in v1.
- [ ] Add/complete tests for hostile/corrupt manifest JSON, symlink/path
  traversal attempts, malformed env-file, shell metacharacters in board
  path, stale-lease race, malformed/oversized pause file and log, scope
  traversal, and sanitized classifier messages.

**Done when:** security checklist passes with tests and no secret leakage.

---

### R3.4 Documentation, release metadata, and final verification

**Depends:** R2.3, R3.1, R3.2, R3.3

- [ ] Update docs:
  - `docs/ORCHESTRATOR.md`: link spec/tasks; runtime supervision model.
  - `docs/ARCHITECTURE.md`: supervisor control plane, manifests, OS service.
  - `docs/DELIVERY.md`: replace "supervision is foreground/manual"
    language with supervisor behavior and fallback without service;
    document provider-limit pause/recovery and legacy pool classification.
  - `docs/HA.md`: distinguish relay failover from supervisor/reboot
    recovery; link Phase 4 boundaries.
  - `docs/LONG_RUNS.md`: install supervisor, reboot recovery, env-file,
    credential caveats, manual stop semantics, provider quota/usage-limit
    pauses, reset/opaque fallback behavior, `supervisor limits`/
    `clear-limit`, and local-only `--ignore-limit-pause`.
  - `README.md` + CLI help: `supervisor` commands including `limits`/
    `clear-limit` and `--ignore-limit-pause`, quickstart, service scopes,
    reboot/provider-limit guarantees/limits, examples.
  - `docs/COMPATIBILITY.md` for harness failure/reset evidence shapes,
    resume behavior, and provider-limit classification limits per harness.
  - `CHANGELOG.md` entry (match current versioning/release process).
- [ ] Ensure `node sync-embeds.mjs --check` passes if embedded CLI content
  changed.
- [ ] Add manual verification matrix results for:
  - Linux systemd user (linger) + real reboot;
  - macOS LaunchAgent (and LaunchDaemon if available) + real reboot;
  - Windows Task Scheduler user/system scope + real reboot;
  - record exact commands, environment notes, pass/fail.
- [ ] Run full `npm test` (including new suites), `node --check` touched JS,
  and review `git diff` for accidental changes.
- [ ] Verify acceptance criteria in spec §14 one by one.

**Done when:** code, tests, docs, and manual reboot proof are all present;
all tests pass; no uncommitted placeholders/TODOs remain in required paths.

---

## Phase 4 — Optional cross-host failover (post-v1)

Not required for single-host reboot resilience. Gate on v1 being stable.

### R4.1 Syncable manifests and capability negotiation

**Depends:** R3.4

- [ ] Add `crews` to sync whitelist with new capability `supervisor` in
  `RELAY_CAPS`/`board-caps.json`; peers without capability skip histories
  with clear degradation note.
- [ ] Sync only manifest configuration/resolution; never sync
  `supervisor/` runtime, run journals, service metadata, env files, or
  worker-sessions (harness session stores are host-local).
- [ ] Merge policy: HLC LWW under per-crew lock, or field-level merge for
  `state`/desired; conflicts preserve terminal states over active states
  and record audit. Test split-brain manifest edits.
- [ ] Add validation on pulled manifests (schema, bounds, no secrets).

**Done when:** two synced boards converge on manifests while local runtime
stays local.

---

### R4.2 Fenced cross-host supervisor leadership and fresh failover

**Depends:** R4.1

- [ ] Supervisor reads relay role/fence configuration; only an active
  leader/fenced supervisor mutates. Reuse `tryAcquireFence` semantics or an
  equivalent external URL/path fence for cross-host leadership.
- [ ] Standby supervisor (or promoted relay) waits; on promotion acquires
  fence, reconciles manifests.
- [ ] Host-aware observation: recorded `hostId` different from local =>
  lane dead regardless of local pid; never touch unknown host pids.
- [ ] Cross-host resume: harness session local unavailable => fresh
  rehydration path from manifest (worker prompts regenerated, checkpoints
  via synced board, workspace/cwd existence check; missing workspace/cwd =>
  needs_attention, no spawn into wrong path).
- [ ] Harness binaries/auth availability surfaced clearly.
- [ ] Tests with two board dirs + file fence: only leader launches; failover
  relaunches from synced manifest without duplicate hosts mutating;
  stale/host-mismatched pids never killed.

**Done when:** a promoted replica can resume durable crews after host loss
under fence protection, with documented limits (no live session migration,
workspace/auth must exist).

---

### R4.3 Cross-host operations docs

**Depends:** R4.2

- [ ] Document topology, fence requirement, split-brain risks, workspace
  prerequisites, manual promotion/demotion, and what is/isn't synced.
- [ ] Add HA/failover test plan and update `docs/HA.md`; update spec status.

---

## Manual OS reboot smoke checklist

Run only after R2.3/R2.4 and automated tests pass.

### Linux

- [ ] `crewbus supervisor install --env-file ~/.config/crewbus/supervisor.env`
  (mode 0600); confirm unit path and `systemctl --user is-enabled`.
- [ ] For pre-login boot: enable linger (`loginctl enable-linger "$USER"`),
  reboot, log in or wait for boot; verify `systemctl --user status` and
  `crewbus supervisor status` show leader.
- [ ] Spawn a crew with a sleeping/fake harness; kill worker and orchestrator;
  verify automatic recovery.
- [ ] Reboot; verify orchestrator + unfinished worker lanes relaunched,
  completed/stopped lanes untouched.

### macOS

- [ ] Install user agent; confirm `launchctl print gui/$UID/<label>`.
- [ ] Kill supervisor and harness; verify KeepAlive restart + adoption.
- [ ] Reboot/login; verify service starts and reconciles.
- [ ] If testing system scope: LaunchDaemon loads at boot with service
  account env/credentials; verify permissions/warnings.

### Windows

- [ ] Install user task; confirm Task Scheduler shows task with
  restart-on-failure and no execution limit.
- [ ] Kill supervisor and harness; verify task restart/adoption.
- [ ] Reboot and log in; verify service starts and reconciles. If testing
  system scope: confirm SYSTEM task runs at startup with configured env
  file and credentials; verify workspace access.

### Provider-limit smoke (run on at least one OS)

- [ ] Use a fake/fixture harness that emits a recognized provider usage-limit
  terminal error with a short future reset; confirm lane enters
  `quota_blocked`, no respawn occurs before reset, shared scope appears in
  `supervisor limits`/`status`/`doctor`, and no crash respawn counter
  changed.
- [ ] Run a second lane/orchestrator sharing the scope and confirm the pause
  is shared and live lanes are not killed; confirm a different scope
  continues.
- [ ] Reboot during the pause and verify the lane does not launch early;
  after reset+grace+jitter it launches once.
- [ ] Use a reset-less usage-limit fixture and verify retries at 2, 5, 15
  minutes then `needs_attention`, not a tight loop.
- [ ] Trigger hard-quota (402) or reset-too-far handling, confirm
  `manual_block`/`needs_attention`, then recover with `supervisor
  clear-limit --scope <key>` + `supervisor resume --crew <id>`.
- [ ] Confirm `provider-limits.json`/status outputs contain no raw logs or
  credentials and that a local `--ignore-limit-pause` launch is refused
  from a remote/orchestrator action.

---

## Final acceptance gate

- [ ] Spec §14 criteria pass, including provider-limit classification,
  shared pauses, reset/opaque fallback, overrides, and no-spin guarantees.
- [ ] `npm test` passes with new supervisor/lease/service/quota/fault
  suites.
- [ ] `node sync-embeds.mjs --check` passes.
- [ ] No secrets in `crews/`, `supervisor/`, status output, or service
  artifacts (grep/inspection test included).
- [ ] Working tree contains no debug failpoints enabled by default.
- [ ] Manual reboot evidence recorded for at least one supported OS per
  release, with others called out as unverified until tested.
