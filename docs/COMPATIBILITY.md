# Compatibility matrix

Eight adapters depend on fast-changing vendor surfaces (hooks, MCP behavior,
CLI flags). This table records what crewbus expects and when it was last
verified. When a harness ships a new release, re-verify its row and update
the date; `crewbus doctor` checks wiring presence on your machine (see
note below).

Standard-surface preference: where a harness accepts plain MCP tools or
standard lifecycle hooks, crewbus uses those — not per-vendor private
APIs — so rows below stay valid longer. Reasoning selection is opt-in:
unset omits every reasoning flag/setting so harness defaults apply; a value
is passed through each harness's native mechanism (see the rows below and
`## Reasoning selection`).

| Adapter | Hooks surface | MCP surface | CLI flags used by `spawn` | Last verified |
|---|---|---|---|---|
| opencode 1.19.6 / 2.6.7 | v1: plugin `client.session.promptAsync` (~1s poll) + `experimental.session.compacting`; v2: plugin `ctx.session.synthetic` (~1s poll) + `ctx.session.hook("compaction")` | `dm-send` tool (v1 `.opencode/tools/` auto-load; v2 plugin registers it via `ctx.tool.transform`) | `run` + brief via `--file`; v1 adds `--dir <cwd>`, v2 omits it (child cwd is authoritative); `--auto` = auto-approve non-denied permissions (dangerous); reasoning: v1 `--variant <level>`, v2 `-m <model>#<level>` (v2 requires a model) | 2026-12-16 live CLI 1.19.6 (v1); 2026-12-27 live CLI 2.6.7 (v2 tool registration/execution, synthetic delivery, resume, `session_v2` storage, permission config) |
| claude (Claude Code 2.1.348) | SessionStart + Stop (`{"decision":"block","reason":"…"}`) + PostToolUse/SessionStart `asyncRewake` waiters (`crewbus-hook wait`, exit 2 wakes idle/mid-turn sessions) | stdio MCP (`dm_send`/`dm_inbox`/…) + marketplace-ready bundle in `claude-plugin/` | `-p` (headless), brief on stdin, `--session-id <uuid>` pre-assign, `--allowedTools` includes `mcp__crewbus__*`, `--max-turns <n>` (hidden from `--help`; parser accepts); `--auto` = `--dangerously-skip-permissions` + `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1` (env cleared otherwise); reasoning: `--effort <level>` | 2026-12-16 (live Claude Code CLI 2.1.348; hook/compaction event names + flag parser re-checked) |
| codex (Codex CLI 0.178.0) | SessionStart + Stop, `{"decision":"block","reason":"…"}` | Dynamic ephemeral MCP mounted via `-c mcp_servers.crewbus.*` at spawn time, or user TOML config | `exec --json --sandbox <mode> -c approval_policy="never" --dangerously-bypass-hook-trust --skip-git-repo-check -C <cwd>`; `--auto` adds `--dangerously-bypass-approvals-and-sandbox`; brief via stdin + positional; resolved real exe runs `shell:false`; reasoning: `exec --effort <level>` | 2026-12-16 (live CLI 0.178.0; `exec --help`, `mcp list`, direct-exe spawn, and config injection re-checked) |
| antigravity (`agy` 1.5.32) | Stop + PreInvocation flat handler arrays, `{"decision":"continue","reason"}` / `injectSteps` with nested `{"systemMessage":{"systemMessage":"…"}}` | `.agents/mcp_config.json` (or `~/.gemini/config/mcp_config.json`) | `--print` (`-p`), brief inline; default `--mode accept-edits`; `--auto` = `--dangerously-skip-permissions` (native approval requests can still surface); reasoning: `--effort <level>` | 2026-12-16 (live CLI 1.5.32; hooks schema, config paths, and flat-array doctor checks re-checked) |
| grok-build (`grok` 1.0.112) | Stop + PostToolUse (`{"decision":"block","reason"}` same-turn notes), `monitor`-tool event stream (`crewbus-hook monitor`, ~1s), `scheduler_create` 60s-minimum fallback | `grok mcp add --scope project crewbus -- node ./bin/crewbus-mcp.js` | headless `--prompt-file` (`-p` prints + exits); default `--permission-mode auto --max-turns 50`; `--auto` = `--always-approve` (blanket, cf. `acceptEdits` middle ground); reasoning: `--reasoning-effort <level>` | 2026-12-16 (live CLI 1.0.112 + official updater re-checked; hooks docs citation from 2026-10-07 stands) |
| cursor (`cursor-agent`) | sessionStart + stop, Claude-compatible envelope | `.cursor/mcp.json` (stdio) | `cursor-agent -p --force --trust` (`--auto` adds `--yolo`); reasoning: model param `model[effort=<level>]` (requires a model; no standalone flag) | 2026-09-26; CLI flags re-checked 2026-10-07 vs `bin/lib/spawn.js:572-584` |
| qwen (Qwen Code) | SessionStart + Stop + PostCompact in `.qwen/settings.json` (`crewbus-hook` styles; PostCompact rehydration) | stdio MCP via `.qwen/settings.json` | `--output-format json --session-id <uuid> --model <m> --max-session-turns 50`; `--auto` = `-y --approval-mode yolo`; brief positional + stdin; reasoning: generated settings overlay key `model.reasoningEffort` via `QWEN_CODE_SYSTEM_SETTINGS_PATH` (no CLI flag) | 2026-10-25 (vendor docs: features/hooks.md, configuration/settings.md) |
| deepseek (`dsh` 0.3.0-rc.3, profile `headless`) | Experimental hooks bridge `@deepseek-ai/dsh-hooks-claude-code` (`SessionStart` + `Stop` in `.dsh/crewbus-hooks.json`; SessionStart requires JSON `hookSpecificOutput.additionalContext`; no compaction events). Installed via `dsh plugin --profile headless add @deepseek-ai/dsh-hooks-claude-code@0.3.0-rc.3 @deepseek-ai/dsh-hook-protocol@0.3.0-rc.3` (profiles disable automatic peer installation); config reached through the generated `--patch` overlay | stdio MCP via `@deepseek-ai/dsh-mcp-client` row in `.dsh/crewbus.overlay.yml` (manual `--patch`; DSH does not auto-discover it) | `--profile headless [--patch <project>] [--patch <model/reasoning>] --json`; supervised/autoEdits = `--permission-mode workspace-write --approval-policy ask`; auto = `danger-full-access` + `never`; brief on stdin; `--add-dir <git-common-dir>` for linked worktrees; resume appends `--session-id <captured>`; reasoning: generated patch row `config.reasoningEffort` (reasoning-only uses default model `deepseek-flash`) | 2026-12-17 (DSH npm 0.3.0-rc.3 source/docs at commit `d87fa15`; static verification only — local Node 24.11 is below DSH's `^24.22.3 \|\| >=26.13.1` engine range so live execution was not possible) |

2026-12-16 re-check scope: installed adapters were probed against live binaries
(opencode 1.19.6, Claude Code 2.1.348, Codex 0.178.0, agy 1.5.32, grok 1.0.112);
qwen and cursor rows were left untouched. Codex `-c/--config` is marked
deprecated in 0.178.0 help but still works and is required for ephemeral MCP
configuration; the resolved real exe runs with `shell:false` so literal TOML
quotes survive. Claude `--max-turns` remains hidden from `--help` but is
accepted by the parser. Antigravity uses flat handler arrays and nested
`systemMessage.systemMessage` in `injectSteps`.

2026-12-17 scope (DeepSeek): verified statically against the DSH 0.3.0-rc.3
sources/docs (launcher grammar, patch order/replacement semantics, headless
flags and JSON session event, permission/approval presets, model row, hooks
bridge protocol, MCP row schema). No live binary run was possible under the
local Node version. DeepSeek's hooks bridge is experimental; the project
overlay is not auto-discovered, so DSH must be launched with the `--patch`
flags crewbus supplies (spawn/launch do this automatically), and the bridge
plugin must be installed once per profile. The bridge has no compaction event;
`crewbus-hook compact` remains available manually. Headless auth reads
`DEEPSEEK_API_KEY` from env, project `.env`, or `$DSH_HOME/.env` (saved GUI
sign-in is ignored); crewbus scrubs env API keys from workers by default, so
use project `.env` or pass `--allow-env DEEPSEEK_API_KEY`.

2026-12-27 scope (opencode v2): verified against live opencode 2.6.7. `run`
removed `--dir`, so crewbus passes the child cwd via spawn for v2 and keeps
`--dir` for v1 (unknown/undetected versions keep the v1 flag as the safe
default). The dual `.opencode` plugin loads via v2 `setup(ctx)` (stripping the
v1 `server` key), registers the dynamically imported `dm-send` tool through
`ctx.tool.transform`, registers the `compaction` session hook, delivers via
`ctx.session.synthetic`, and returns a disposer that clears its poll timer.
`run --session <id>` after the positional message resumes the same session.
The SQLite session table is `session_v2` with the same
`id/title/directory/time_created` columns; the legacy `permission` object in
`opencode.json` is still accepted and normalized to the v2 `permissions`
array by `opencode debug config`.

M6 re-check scope (2026-10-07): the `CLI flags used by spawn` column above was
re-verified against `buildSpawnTarget()` in `bin/lib/spawn.js` (line refs per
row). The Hooks and MCP columns were NOT re-probed then (no live vendor binaries /
vendor-docs re-check performed) — their prior dates stood as-is.

## Session-id capture (for a future `respawn`)

Spawn boots opencode/claude/codex/grok/qwen/deepseek with JSON log output so `spawn-status`
can recover the harness session id into `worker-sessions/<name>.json`.
Status per harness (re-check the "no" rows when vendors change flags):

- opencode: yes (`run --format json` event stream, id arrives early; no
  pre-set flag exists, so a kill before first output falls back to opencode's
  SQLite session DB — v1 table `session`, v2 table `session_v2` — matching
  `title = crewbus:<name>`, normalized cwd, and the spawn window via
  `node:sqlite`).
- claude: yes, pre-assigned (`--session-id <uuid>` minted at boot, plus
  `-p --output-format json` corroboration; note `-p` sessions need the
  explicit id — `--continue` skips them).
- grok: yes, pre-assigned (`-s <uuid>` minted at boot; `--output-format
  json` corroborates end-of-run — the pre-assign closes the mid-run-kill
  gap).
- codex: yes (`exec --json` emits `thread.started {thread_id}` first;
  verified against live Codex CLI 0.163.0 — `session_id: ThreadId`, one namespace,
  accepted by `exec resume <id>`).
- cursor: no — id lives in `stream-json`, spawn uses plain print mode.
- agy: no — `--print` emits answer text, not the conversation id.
- qwen: yes, pre-assigned (`--session-id <uuid>` minted at boot, plus `--output-format json` corroboration; mid-run kill leaves resumable id on record).
- deepseek: yes, log-captured (`--json` emits a `{"type":"session","sessionId":"session-<uuid>"}` event first; no fresh-run pre-assign because `--session-id` only resumes an existing persisted session with matching cwd, so a kill before first output still loses it).

## Resume commands (used by `respawn`)

Honesty authority: `packages/contracts/harness.json` (`version: 1`,
frozen-M0). `resume:true` for opencode / claude / codex / grok / qwen /
deepseek; `resume:false` for antigravity / cursor / UIs render resume
unsupported for those two and never fake continuity. Flags below mirror
`buildRespawnTarget()` in `bin/lib/spawn.js` and the `LAUNCH_DRIVER_FALLBACK`
table in `bin/lib/launch.js`.

- opencode: `run --session <id>` (+ `--file`, `--format json` as at spawn;
  v1 also adds `--dir <cwd>`, v2 omits `--dir` because the child cwd is
  authoritative; v2 accepts `--session` after the positional message).
- claude: `-p --resume <id>` (never `--session-id` alongside — resume
  rejects the combination); `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` is set
  on respawn so a killed turn continues.
- codex: `exec <parent opts> resume <id> "<catch-up>"` (parent options
  precede the subcommand; prompt inline — `exec` has no `--file`).
- grok: `--prompt-file <catch-up> -r <id>`.
- qwen: `--resume <id>` (or `-r <id>`).
- deepseek: parent `headless` invocation + `--patch` overlays + `--json` with
  `--session-id <id>` appended as the last app flag.
- agy: `-p "<catch-up>" --conversation <id>` — HONESTLY UNSUPPORTED
  (`resume:false`): no stable conversation id on stdout, so there is
  rarely an id to pass; the flag is what `respawn` would use IF one were
  captured (cf. session-id capture: no).
- cursor: `-p --force --resume <id> "<catch-up>"` — HONESTLY UNSUPPORTED
  (`resume:false`): the id lives in `stream-json` while spawn uses plain
  print mode; same conditional as agy.
  (`resume:false`; `bin/lib/spawn.js:273-274,288-290`).

## Reasoning selection

`--reasoning <level[,level...]>` mirrors `--model`: a single value applies
to every worker, a comma list cycles in worker order, and
`--worker-auto-reasoning <level>` overrides the coordinator lane. Unset
means no reasoning flag or setting is emitted at all, so each harness keeps
its own default. Explicit values are passed through verbatim (max 100
chars; crewbus does not restrict the level vocabulary):

- claude / antigravity (`agy`): `--effort <level>`
- grok: `--reasoning-effort <level>`
- codex: `exec --effort <level>`
- cursor: merged into the model parameter as `model[effort=<level>]`
  (requires a model; fails clearly without one)
- opencode v2: merged into `-m <provider/model>#<level>` (requires a model);
  opencode v1 / unknown version: standalone `--variant <level>`
- qwen: no CLI flag; crewbus writes a per-reasoning overlay and points
  `QWEN_CODE_SYSTEM_SETTINGS_PATH` at it, setting `model.reasoningEffort`
  (with `QWEN_CODE_SYSTEM_DEFAULTS_PATH` pointing at the normal defaults
  file). Dry-run prints the env prefix without writing the overlay.
- deepseek: generated `--patch` overlay row
  `- id: agent-default-model` with nested `config.provider`,
  `config.model`, and (when set) `config.reasoningEffort`; reasoning-only
  uses model `deepseek-flash`. Model-only keeps the historical overlay
  path/hash; adding reasoning salts it so variants do not collide.

The worker-session record persists the selected model and reasoning, so
`respawn` reproduces them without repeating flags.

## `doctor`: what it checks (and what it can't)

`crewbus doctor` validates Node ≥ 18, board schema v2, the `AGENTS.md`
block, and per-harness wiring files (hook references, MCP server entries).
It prints `ok` / `FAIL` / `info` lines and exits 1 when broken, plus the
resolved board, `CREWBUS_DIR` state, cwd, and git rev for split-board
diagnosis.

Behavioral note: `doctor` checks wiring *presence*, not live harness
behavior — steps it cannot verify (e.g. Codex/grok MCP registration, trust
grants, harness binaries actually running) print as `info` reminders. For
DeepSeek, `doctor` verifies `.dsh/crewbus-hooks.json` and
`.dsh/crewbus.overlay.yml` presence, checks the `headless` profile's installed
hooks-bridge packages (`dsh-hooks-claude-code` and `dsh-hook-protocol`) and
pinned version, probes `dsh --version`, and prints the `dsh plugin` install
command when the bridge is missing; it also notes the absent PostCompact hook
and credential/.env guidance. Where
a harness binary is installed, prefer the behavioral check: invoke
`<harness> --version` / `--help` and confirm the flags in the row above
still exist; treat a missing binary as "not installed", not as a failure.
Contributions extending `doctor` toward behavioral checks (tolerant when the
binary is absent) are welcome — keep them read-only and fast.

## Harness-release CI note

On each harness release (where licensing allows), re-run `npm test` with the
new harness binaries present so `test/integration.mjs` exercises the real
`spawn --dry-run` paths, refresh the `Last verified` dates above, and note
any flag changes in the changelog. Vendors change flags without notice —
this table rots unless someone re-checks it per release.

## Control-plane additions (v10.0.0)

Since the last vendor-verification dates above, the control plane landed
(M0+M1 `2a1015c`, M6-lite `0893026`, M2 `3715344`, M3 `46e8989`, M4
`2972b1c`, M5 `7569ddd`) — all ADDITIVE, confirmed against the current
tree. No verified adapter, session-capture, resume, or compaction row moved:

- `crewbus spawn`: consolidated `--body-file`, `--permission`, `--yes`, and
  `--dry-run` (formerly in `crewbus launch`). `bin/lib/launch.js` continues
  to validate `POST /api/launch` against `packages/contracts/launch.json`.
- `crewbus harnesses [detect]`: lists the 9 drivers with live binary
  presence via `detectHarnessBinaries()` (`bin/lib/launch.js`; contracts
  file wins when it holds 9 drivers, else the fallback table).
- `relay pair qr`: prints the one-time `crewbus://pair` URL (secret in
  `#fragment`, never query) alongside the plain token
  (`bin/crewbus.js:4523-4530`; `buildPairUrl`, `bin/lib/launch.js:127-132`).
- Pair API: `POST /api/pair/issue`, `POST /api/pair/exchange`,
  `GET /api/pair/devices`, `POST /api/pair/revoke`
  (`bin/crewbus.js:5372,5498,5624,5661`); device creds stay relay-local
  (never synced/exported — see `docs/VERSION_SKEW.md`).
- `POST /api/launch` on relay (`bin/crewbus.js:5224-5232`, same gates as
  `/api/spawn` plus launch-plan validation) and web dashboard
  (`bin/lib/web.js:1107-1109`); `GET /api/harnesses` (`bin/lib/web.js:1091-1097`)
  and `GET /api/routes` (`bin/lib/web.js:1098-1106`; relay shape at
  `bin/crewbus.js:5805-5814`); `serve --advertise-routes --pair-qrcode`
  (`bin/crewbus.js:4690-4694`).
- `driver` field: worker records carry `driver`/`spawnedHarness`
  (`bin/lib/spawn.js:706-710`; remote-spawn results, `bin/lib/relay.js:299`);
  the dashboard renders `driver` + `resume` per the contracts table
  (`bin/lib/web.js:385,631,781`); `launch --dry-run` previews per-driver
  resume support (`bin/crewbus.js:3001`).
- Capability `launch`: `controlPlaneCaps` in
  `packages/contracts/board-caps.json:8` (with the degrade note at `:17`);
  advertised alongside the relay caps (`bin/crewbus.js:4530,5809`;
  `bin/lib/web.js:1104`).

Explicit statement: none of the above renames, removes, or re-semantics any
`spawn` flag, session-capture shape, `respawn` flag, or compaction hook in the
verified rows — `buildSpawnTarget()` (`bin/lib/spawn.js:493-596`) and the
`harness.json` driver truth (now 9 drivers — the original 7 plus DeepSeek
in a later pass, `resume` flags included) is read by the control plane through
`launchDrivers()`.
Carve-out (not this pass): the grok compaction row below was rewritten to
2026-10-07 by concurrent in-progress work (grok `PostCompact` init/doctor
wiring, uncommitted in `bin/crewbus.js`) — its vendor-docs citation was not
checked here.
See `docs/VERSION_SKEW.md` for how old peers degrade against these caps.

## Compaction hooks (context rehydration after summarize/compact)

A long-running agent that survives a harness compaction wakes up having
forgotten its name, board path, and token. The shared rehydration surface is:

  crewbus-hook compact --from <you> [--board <path>]

which prints a minimal identity card (agent, board, token-file path, inbox
next step; spawned workers also get their brief promptPath read
best-effort from `worker-sessions/<agent>.json`). It never fails on missing
files — it prints what is known — so it is safe to wire as a
post-compaction hook anywhere. The opencode watcher pushes the same card
automatically via v1 `experimental.session.compacting` or v2
`ctx.session.hook("compaction")`.

| Harness | Rehydration surface | Last verified |
|---|---|---|
| claude (Claude Code) | `SessionStart` hook with `"matcher": "compact"` (re-inject after every compaction), and/or `PreCompact` (before; can block compaction) / `PostCompact` (after) | 2026-12-16 (live CLI 2.1.348; `PreCompact`/`PostCompact`/`asyncRewake` names confirmed; vendor docs citation from 2026-10-05 stands) |
| opencode | v1: plugin `experimental.session.compacting` handler (`input: { sessionID }`, push lines into `output.context`); v2: plugin `ctx.session.hook("compaction", cb)` (`event: { sessionID, system: SystemPart[] }`, append a `{ type: "text", text }` system part) | 2026-12-16 live CLI 1.19.6 (v1); 2026-12-27 live CLI 2.6.7 (v2 plugin setup registered the compaction hook; callback shape verified against v2 schema + unit harness) |
| codex (Codex CLI) | `PreCompact` / `PostCompact` in hooks config, matcher on `trigger` = `manual`/`auto` (plain stdout ignored; JSON common-output fields) | 2026-10-05 (vendor docs: developers.openai.com/codex/hooks, codex-rs hooks source); binary version re-checked 2026-12-16 (0.178.0) |
| cursor (`cursor-agent`) | `preCompact` (lowercase c) in `.cursor/hooks.json` — observational only (`user_message` output; cannot block or follow up). Claude-format `PreCompact` also maps via third-party hooks | 2026-10-05 (vendor docs: cursor.com/docs/hooks, third-party-hooks) |
| grok-build (`grok`) | `PostCompact` in `.grok/hooks/crewbus.json` (`crewbus-hook compact` rehydration, same invocation shape as claude/codex; project hooks need folder trust — `/hooks-trust` or launch with `--trust`). Fallback for older grok builds: run `crewbus-hook compact --from <you>` as the first post-compaction step, or surface it via the `monitor` stream | 2026-10-07 (vendor docs: docs.x.ai/build/features/hooks — `PreCompact`/`PostCompact` lifecycle events, hook JSON in `~/.grok/hooks/*.json` or `<project>/.grok/hooks/*.json`, event JSON on stdin (`hookEventName`, `sessionId`, `cwd`, `workspaceRoot`) + `GROK_*` env vars, `type` `command`/`http`, project hooks require trust); binary version re-checked 2026-12-16 (1.0.112) |
| qwen (Qwen Code) | `PostCompact` in `.qwen/settings.json` (`crewbus-hook compact` rehydration, same invocation shape as claude/codex) | 2026-10-25 (vendor docs: features/hooks.md) |
| deepseek (`dsh`) | none — the headless hooks bridge supports only `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`, `SubagentStart`, `SubagentStop`; no compaction event. Run `crewbus-hook compact --from <you>` manually after compaction if needed | 2026-12-17 (DSH 0.3.0-rc.3 hooks-bridge docs/source; static) |

## Permission pre-approvals

`init --harness` pre-approves *board-only bus I/O* so spawned workers never
stall on the bus itself (crewbus MCP server, hook/CLI commands mentioning
crewbus, board-path reads). All writes are additive JSON merges (same
pattern as hooks/MCP merges): user config is never overwritten, re-runs are
byte-identical. Harness permissions otherwise stay the user's — init
deliberately does NOT widen edits/writes outside the board, network access,
or unrelated commands/tools.

| Harness | Allowlist surface | What `init` writes | Deliberately NOT widened | Status |
|---|---|---|---|---|
| claude (Claude Code) | `.claude/settings.json` `permissions.allow` | `mcp__crewbus__*`, `Bash(node *crewbus* *)`, `Bash(crewbus* *)`, `Read(./.crewbus/**)` | everything else (edits, network, other Bash/Read) | verified 2026-10-05 (vendor docs: code.claude.com permissions) |
| opencode 1.19.x (v1) / 2.6.7 (v2) | `opencode.json` project `permission` object | `dm-send: allow`, `bash: {"*crewbus*": allow}`, `read: {"**/.crewbus/**": allow}` (absent keys/patterns only; shorthand strings left alone) | `edit`, `write`, other tools; v2 `permissions` array format not written directly (v2 accepts and normalizes the legacy `permission` object) | verified 2026-12-16 (live 1.19.6 `opencode debug config` accepts v1 shape) and 2026-12-27 (live 2.6.7 `opencode debug config` accepts + normalizes the same object; vendor docs: opencode.ai permissions) |
| cursor (`cursor-agent`) | `.cursor/permissions.json` | `mcpAllowlist: ["crewbus:*"]`, `terminalAllowlist: ["node:*crewbus*", "crewbus"]` | `autoRun` classifier, in-app terminal allowlist beyond bus commands | verified 2026-10-05 (vendor docs: cursor.com permissions reference) |
| qwen (Qwen Code) | `.qwen/settings.json` `permissions.allow` | `mcp__crewbus__*`, `Bash(node *crewbus* *)`, `Bash(crewbus* *)`, `Read(./.crewbus/**)` | everything else (edits, network, other Bash/Read) | verified 2026-10-25 (vendor docs: configuration/settings.md) |
| codex (Codex CLI) | none (project-local) — skipped | nothing (code comment in `applyHarness`) | `approval_policy`, `mcp_servers.*.approval_mode` (TOML user config; project `.codex/config.toml` needs folder trust first). Note: `spawn` injects `-c approval_policy="never"`, `--dangerously-bypass-hook-trust`, and dynamic ephemeral MCP configuration via `-c mcp_servers.crewbus.*` at runtime (resolved real exe runs `shell:false`; `-c` is marked deprecated in 0.178.0 help but still required) | verified 2026-12-16 against live Codex CLI 0.178.0 (flags + MCP list re-checked) |
| grok-build (`grok`) | none (project-local JSON) — skipped | nothing (code comment in `applyHarness`) | `[permission]` rules in `.grok/config.toml` (TOML — no zero-dep-safe merge); note grok reads Claude-compat `.claude/settings.json`, covered under `--harness claude` | unverified (vendor docs: docs.x.ai permissions; community config reference) |
| antigravity (`agy`) | none (project-local) — skipped | nothing (code comment in `applyHarness`) | `permissions.allow` with `mcp(server/*)`, `command(...)` lives in GLOBAL `~/.gemini/antigravity-cli/settings.json`, which init never touches | unverified for project-local (vendor docs: antigravity.google permissions) |
| deepseek (`dsh`) | none — skipped | nothing (code comment in `applyHarness`); permissions come from spawn/launch flags (`--permission-mode` + `--approval-policy`) | no project-local allowlist surface used; `--auto` maps to `danger-full-access` + `never` approval, `autoEdits` warns and maps to supervised (`workspace-write` + `ask`) | 2026-12-17 (DSH 0.3.0-rc.3 headless/permission sources; static) |
| copilot | n/a — skipped | nothing (not an `init --harness` adapter) | all copilot approval policy | unverified (no adapter in this repo) |

Verification: `node test/crewbus.approvals-init.mjs` asserts the three
wired harnesses (entries written, re-run byte-identical, user config
preserved) and that the skipped harnesses gain no approval files. Re-verify
a row when its vendor changes the allowlist format.


---

## Scale Limits & Budgets

Stated plainly:
- `crewbus send --to` fans out to up to **10,000 recipients** (a broadcast messaging ceiling).
- `crewbus spawn` boots one harness process per worker (default max 20 per invocation). Live processes consume CPU/RAM and should be budgeted like compute.
- `MAX_FWD_DEPTH` is capped at 5 to prevent infinite message bounce loops.
- Rate limits: standard send rate cap is 30 messages/minute per agent (`--no-rate-limit` to override).

---

## Version Skew & Backwards Compatibility

Mixed-version fleets are supported with strict backwards compatibility:
- Relays negotiate capabilities via `packages/contracts/board-caps.json`.
- Missing or older relay features degrade loudly with human-readable guidance, never obscure 500 crashes.
- Older agent records without `role` automatically default to `worker`.
- Plaintext token migration: legacy agent records with plaintext tokens are re-hashed upon successful login and plaintext is deleted.

---

## Operational Troubleshooting Matrix

Start with `crewbus doctor` — it validates board resolution, working copy path, git revision, and hook/MCP configuration.

| Symptom | Probable Cause | Corrective Action |
|---|---|---|
| `offline - harness detection failed` | Harness CLI binary is missing from system `PATH` | Run `crewbus harnesses detect`. Install the harness CLI (e.g. `claude`, `opencode`) and verify `PATH`. |
| DeepSeek headless auth fails / ignores saved login | DSH headless reads `DEEPSEEK_API_KEY` from env, project `.env`, or `$DSH_HOME/.env`; saved GUI sign-in is ignored, and crewbus scrubs env API keys from workers by default | Put the key in project `.env`, or pass `--allow-env DEEPSEEK_API_KEY`; confirm `dsh plugin --profile headless add @deepseek-ai/dsh-hooks-claude-code@0.3.0-rc.3 @deepseek-ai/dsh-hook-protocol@0.3.0-rc.3` for hooks |
| `no route worked (Aborted)` | Socket timeout or firewall drop during QR pairing | Mobile shell v0.6.4+ retries automatically; check Wi-Fi / LAN route or use Tailscale. |
| Split board / different inboxes | Agents resolved different `.crewbus/` directories | Check `[board <path>]` echo in CLI output. Set `CREWBUS_DIR` explicitly. |
| `wrong token` / auth failure | Token missing or from a different name | Tokens print once at mint. Reuse the saved token or run `crewbus token rotate --from <name>`. |
| Post-compaction identity loss | Harness context summary wiped session memory | Run `crewbus recover [--session <id>]`. Never register temporary names like `unknown` or `me`. |
| PowerShell comma list splatting | PowerShell splats unquoted `,` into arguments | Quote comma lists in PowerShell: `--add "w1,w2"` or `--to "w1,w2"`. |
| Drive root refusal (`C:\.crewbus`) | Detached process ran without parent directory | Set `CREWBUS_DIR` explicitly or run `crewbus init` in the repo root. |

---

## When NOT to Use crewbus

crewbus is optimized for local-first, mixed-harness multi-agent collaboration. Do NOT use crewbus when:
- **Parent-to-subagent hierarchy in a single harness:** Native subagents (e.g., Claude Code subagents) are simpler when helpers do not need peer messaging or outliving parent sessions.
- **Thousands of concurrent live processes:** Spawning boots actual OS processes per worker. Use distributed runners (Kubernetes, Slurm) for massive concurrency.
- **Strict transactional total ordering:** Delivery is fire-once per push path with at-least-once retry; cross-agent ordering uses timestamps rather than strict total consensus.
- **Untrusted code execution on a shared board:** Board files are unsegmented on the local disk. Use container sandboxes with separate `CREWBUS_DIR` roots for untrusted tasks.

---

## Quickstart

```sh
# 1. Initialize crewbus in your repository
crewbus init --harness claude

# 2. Check wiring health
crewbus doctor

# 3. Launch a live agent crew
crewbus spawn --harness claude --body "Review test coverage and suggest improvements"

# 4. Open the interactive Web Dashboard & QR Pairing Studio
crewbus web --open
```
