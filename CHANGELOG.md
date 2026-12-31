# Changelog

## 13.0.0

- **Main release: built-in `freehand` direct-API harness** (`bin/lib/freehand.js`) — autonomous coding loop with no external CLI required, transcript reload/rollback, bash timeout & overflow spill files, and per-turn token/cost metering. Includes Windows `cmd.exe` quoting fix in `runBashTool` (`windowsVerbatimArguments: true`).
- **Consolidated `crewbus launch` into `crewbus spawn`**: added `--body-file`, `--permission`, and `--yes` directly to `cmdSpawn` and removed the redundant `cmdLaunch` CLI wrapper (`bin/lib/launch.js` continues to validate `POST /api/launch` and `crewbus harnesses`).
- **Docs & metadata**: highlighted crash & reboot persistence (`worker-auto` + supervisor + native OS services + `bootId` guards) in `README.md` and `index.html`; updated driver count to 9 across docs/help; restored `orchestrator` wording and slug in blog (`blog/shared-board-not-parent-orchestrator.html`).

## 12.0.0

Globally renamed `orchestrator` to `worker-auto` (agent/role name, CLI commands/flags, prompts, docs, specs, and filenames) to reinforce that the persistent lifecycle/approvals lane is a peer member of the crew.

## 11.8.0

Worker-Auto resilience supervisor control plane (Phases 0-3): durable crew manifests, OS service backends, provider-limit recovery, pool integration, and hardening.

- **Supervisor foundations & reconciler (Phases 0-1)**: Added durable crew/worker-auto manifests and runtime state, atomic lease/lock primitives, provider-failure classification and shared pause store, deterministic lifecycle planner, managed prompts, reconciler (`bin/lib/supervisor.js`), CLI (`supervisor run|status|complete|stop|resume|adopt|limits|clear-limit`), shared launch gate (`bin/lib/supervisor-launch.js`), and pool integration (`bin/lib/supervisor-pool.js`).
- **Native OS service & reboot recovery (Phase 2)**: Added `bin/lib/service.js` with pure renderers and injectable-runner install/uninstall/status backends for Linux (`systemd`), macOS (`launchd`), and Windows (Task Scheduler + `.cmd` wrapper), wired `supervisor install|uninstall`, and added simulated-reboot and env-file tests.
- **Hardening & security (Phase 3)**: Merged manifest quarantine warnings into reconciler/status output and added `test/crewbus.supervisor-hardening.mjs` covering corrupt manifests/pause files, lease loss, race merges, scope traversal rejection, env-file redaction, and service-artifact quoting.

## 11.7.0

opencode v2 support alongside v1, plus unattended-permission handling for Claude auto workers.

- **opencode v2 adapter**: Version-aware launch/resume and session capture support opencode 2.6.7 alongside 1.19.6. v2 omits the removed `--dir` flag (the child cwd is authoritative), recovers session IDs from `session_v2`, and shares one dual-format plugin/tool with v1: v1 keeps `server`/`promptAsync`/`experimental.session.compacting`, while v2 uses `setup(ctx)`, registers `dm-send` through `ctx.tool.transform`, delivers via `ctx.session.synthetic`, and rehydrates through `ctx.session.hook("compaction")`. Updated contracts, `doctor` output, compatibility/delivery docs, and harness tests.
- **Claude auto-worker permissions**: `spawn`/`respawn` with `--auto` now set `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1` for Claude workers; non-auto Claude launches remove inherited occurrences case-insensitively. Documented in README, compatibility, and isolation docs; added harness regression coverage.

## 11.6.1

Maintenance release: DeepSeek doctor verification, release metadata guard, Pages redeploy idempotency, and docs cleanup.

- **Release metadata guard**: Added `test/crewbus.release-meta.mjs` to `npm test`; it fails when the package version or suite count drifts from README, CHANGELOG, documentation, index, or blog JSON-LD metadata. Corrected stale 29-suite claims to 27.
- **Docs cleanup**: Removed `CONTRIBUTING.md` (legacy multi-agent ownership note) and its active reference in `SECURITY.md`.
- **Pages redeploy idempotency**: `.github/workflows/pages.yml` now deletes stale `github-pages` artifacts before uploading so re-running a failed deployment does not fail with duplicate `github-pages` artifacts.
- **DeepSeek doctor verification**: `crewbus doctor` now checks the `headless` profile's installed hooks-bridge packages (`dsh-hooks-claude-code`, `dsh-hook-protocol`) and pinned version, probes `dsh --version`, and warns when the bridge is missing, versions drift from tested `0.3.0-rc.3`, or `dsh` is absent/untested instead of always reporting the bridge unverifiable.

## 11.6.0

DeepSeek Harness (`dsh`) first-class driver integration.

- **DeepSeek driver (`deepseek`)**: Added the 8th harness driver across `packages/contracts/harness.json` and `launch.json`, launcher/spawn/respawn/relay/web/mobile catalogs, and init/doctor. Uses `dsh --profile headless --json`, stdin briefs, `--permission-mode` + `--approval-policy` mapping (`autoEdits` warns and maps to supervised), and log-captured session IDs from the initial JSON `session` event; resume appends `--session-id <id>`.
- **Project wiring + model overlays**: `init --harness deepseek` writes `.dsh/crewbus-hooks.json` (SessionStart/Stop via the experimental hooks bridge, which needs `@deepseek-ai/dsh-hook-protocol` installed alongside it because profiles disable automatic peer installation) and a marked `.dsh/crewbus.overlay.yml` (hooks bridge + `crewbus` MCP rows); unmanaged overlays are preserved unless `--force`. Spawn/launch pass the overlay via `--patch`, select `deepseek-flash`/`deepseek-v4-pro` with a generated model overlay, and add `--add-dir <git-common-dir>` for linked worktrees.
- **Hook helper + doctor**: `crewbus-hook session-start --style deepseek` emits the required JSON `hookSpecificOutput.additionalContext` payload and `poll --style deepseek` uses the Stop block envelope. Doctor verifies DeepSeek wiring, warns that the bridge plugin cannot be verified, and notes the absent PostCompact hook plus `DEEPSEEK_API_KEY`/`.env` credential guidance.
- **Docs/tests**: Added DeepSeek coverage to harness, launch, web, mobile client, and integration tests plus README/HTML/architecture/compatibility/delivery docs and templates. Verification is static against DSH 0.3.0-rc.3 sources because the local Node 24.11 is below DSH's required engine range.

## 11.5.4

Harness compatibility refresh, Antigravity and Codex integration fixes, and test-suite cleanup.

- **Harness compatibility**: Re-verified opencode 1.19.6, Claude Code 2.1.348, Codex 0.178.0, Antigravity 1.5.32, and grok 1.0.112; updated `docs/COMPATIBILITY.md` with current hook payload shapes, spawn targets, and verified dates.
- **Antigravity hooks**: Emit flat `Stop`/`PreInvocation` handler arrays and nested `systemMessage` injection; `crewbus doctor` validates the current hook shape.
- **Codex spawn**: Resolve the real `codex` executable and launch it with `shell:false` so ephemeral MCP `-c` TOML config is passed intact.
- **Claude plugin metadata**: Bumped `claude-plugin` to 1.0.1 with an icon, one-step marketplace install docs, and a marketplace description.
- **Test suite cleanup**: Retired static digest/control-plane/web-approot scripts, folded rendered client-script parsing into the web-panel test, and trimmed tautological or redundant assertions.

## 11.5.3

CI trusted publishing, blog launch, and SEO/Pages deployment updates. No runtime CLI behavior changes.

- **npm OIDC Trusted Publishing**: Switched `.github/workflows/publish.yml` to Node 24 + GitHub Actions OIDC (`id-token: write`) without `NPM_TOKEN`, and updated `CONTRIBUTING.md`.
- **Static Blog & Pages Deploy**: Added `/blog/` with three technical articles, RSS feed (`blog/feed.xml`), social cards, `sitemap.xml`, `robots.txt`, and updated `.github/workflows/pages.yml` to deploy them.

## 11.5.2

Documentation accuracy and collaboration-layer positioning pass. No runtime behavior changes.

- **CLI docs corrected**: `launch` no longer documents `--from`, `relay pair qr` documents `--from <worker-auto>`, RBAC tables use the real `group`/`relay` actions, and harness counts/qwen session capture now match the CLI.
- **Positioning aligned**: replaced DM-bus framing with the collaboration-layer/board model across `README.md`, `documentation.html`, `index.html`, `AGENTS.template.md`, and `docs/`.
- **Portable docs**: converted absolute `file:///` links to relative paths and verified all anchors and internal links.

## 11.5.1

Performance optimization for board snapshots and mobile client network resilience.

- **Fast Batch Collection (listBatches)**: Preloads message files, broadcasts, and channel logs into memory once instead of repeatedly rescanning the filesystem on disk per batch key. Drops /api/board response time from ~5.8s down to ~188ms (31x speedup) on active boards, resolving mobile connection timeouts.
- **Mobile Client Timeout Bump**: Increased default mobile API request timeout from 8s to 15s in apps/mobile/src/api/client.js to ensure reliable Hub and Missions stream loading over variable Wi-Fi and mobile networks.

## 11.5.0

Consumer chat-threads & execution stream redesign for Web and Mobile.

- **Web Chat Threads & Stream UI**: Redesigned crewbus web into a modern consumer-grade AI coding app inspired by T3 Code, OpenAI Codex Desktop, and Claude Code Desktop. Replaced metrics tables with a central conversation stream, live agent checkpoints, final reports, and interactive inline approval cards.
- **Mobile Missions & Conversation Stream**: Redesigned mobile app around a first-class **Missions Stream** (ROUTES.Briefs), featuring an active mission selector rail, rich user/agent message bubbles, starter recommendation cards, and inline interactive permissions.
- **Inline Interactive Approvals**: When an agent requests permission, an interactive card appears directly within the mission stream on both Web and Mobile with command inspection, guidance feedback, and 1-tap Approve/Decline actions.
- **Anti-Slop Visual Discipline**: Eliminated all decorative emojis in buttons/actions, removed button drop-shadows and glow effects, flattened all cards to clean 1px borders, and toned down accent colors to GitHub/Primer calm forest green (#238636 dark / #1a7f37 light).
- **Mobile Shell v0.7.0**: Updated navigation to a focused 5-tab bar (Missions, Launch, Approvals, Fleet, Hub), added instant launch navigation, and updated theme tokens.

## 11.4.0

Direct launch workflow, searchable single-page documentation, and mobile pairing resilience.

- **Web Launch Studio Streamlining**: Removed the dry-run / preview plan requirement in `crewbus web`. Tapping "Launch Agents" now boots live agents directly, removing extra friction while keeping explicit prompt confirmation.
- **Searchable Documentation**: Added zero-dependency instant client-side search to `documentation.html` with global shortcuts (`/` and `Ctrl+K`), live highlighted match snippets, and full keyboard navigation.
- **Consolidated Architecture & Security Guides**: Consolidated 29 markdown files in `docs/` into unified technical reference guides: `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, and `docs/COMPATIBILITY.md`, with concise stubs preserving normative anchors.
- **Expanded Reference Content**: Added authoritative sections to `documentation.html` covering Security, Threat Model & Isolation (§19), High Availability & Multi-Node Sync (§20), and Troubleshooting & FAQ (§21).
- **Mobile Pairing Resilience**: Added cold ARP / socket timeout retry on QR code pairing in the mobile app, persistent multi-route discovery, and harness-specific model filtering.
- **Updated Mobile Distribution**: Updated mobile build download links in `index.html` with the latest standalone Android APK.

## 11.3.1

Mobile pairing over LAN and cleartext HTTP route support.

- `crewbus web` now automatically detects active non-loopback IPv4 network
  interfaces (e.g. `http://192.168.x.x:port`) and embeds them into one-click
  mobile pairing QR codes (`crewbus://pair`) and `GET /api/routes`, so phone
  apps scanning the QR code receive valid, reachable routes.
- `crewbus web` binds to `0.0.0.0` by default so devices on the local Wi-Fi
  network can connect, while maintaining loopback (`127.0.0.1`) display and
  browser launch formatting.
- `crewbus web` implements `GET /healthz` and `POST /api/pair/exchange` to
  support direct mobile pairing and device credential provisioning without
  requiring a standalone relay server.
- Added `withCleartextTraffic` config plugin to `apps/mobile/app.json` so
  standalone Android APKs permit cleartext HTTP traffic to local LAN relays
  and dashboards.

## 11.3.0

Standard package polish and public npm publishing.

- `crewbus --version`, `-v`, and `crewbus version [--json]` print the installed
  package version. `crewbus <command> --help` prints the reference and exits 0
  instead of running the command.
- `crewbus update` now checks the public npm registry and GitHub Packages,
  picks the highest release, and installs with an explicit registry (plus a
  scoped-registry override) so a user `.npmrc` cannot silently point at the
  wrong place. `--registry <url>` pins a single registry; if the first install
  registry fails, the other is tried for the same version. `--check` output
  names the registry that has the release.
- `crewbus-mcp` and `crewbus-hook` gained `--version`/`--help`; the MCP server
  no longer waits on stdio for those flags, and `serverInfo.version` now reads
  `package.json` instead of the stale hardcoded `2.3.0`.
- `crewbus doctor` reports the installed crewbus package version.
- Public npm (`crewbus`) is now the canonical registry; GitHub Packages keeps
  a scoped `@eamonpluto/crewbus` mirror. `publishConfig.registry` defaults to
  npm; npm publishes use `--access public`. Added keywords/funding,
  `pack:check`, and `publish:npm`/`publish:github` scripts, plus a "Publish"
  workflow for both registries (npm with provenance).
- README, quickstart, documentation, site, installers, and version references
  now describe the unscoped public npm package instead of the scoped name.

## 11.2.1

Kill robustness on Windows.

- `spawn-kill` and `/api/kill` re-check liveness after a failed `taskkill`
  (the process exited between the liveness check and the kill, or taskkill
  returns non-zero for a dying tree) and report `already-exited` instead of a
  false `kill-failed`. Kill tests accept a worker that exited on its own.

## 11.2.0

Worker-Auto model selection.

- `--worker-auto-model <m>` sets the model for the board worker-auto lane
  on `spawn`, `launch`, and `pool`. It applies when the lane is provisioned;
  a standing coordinator is reused with its boot-time model (same rule as
  `--worker-auto-budget-*`).
- Without the flag, behavior is unchanged: spawn/launch use the first
  `--model` entry for the coordinator, and pool boots no coordinator.
- The launch plan/RPC accepts `workerAutoModel`; local web launch and pool
  coordinator provisioning honor it.
- Tests cover the spawn preview, launch plan, web/RPC dry-run, and invalid
  comma lists.

## 11.1.0

Per-worker models for spawned crews.

- `--model` on `spawn`, `launch`, and `pool` now accepts a comma list
  (`--model a,b,c`) applied in worker order and cycled when there are more
  workers than models — the same semantics as `--harness`. A single value
  keeps the previous apply-to-all behavior; the worker-auto lane uses the
  first model.
- Wired through every boot path: CLI `spawn`/`pool`/`pool-resume`, `launch`
  (dry-run + live), the web/RPC `/api/launch`, and relay `/api/spawn`.
  `worker-sessions` records each worker's own model, so `respawn` reproduces
  it.
- RPC/contracts accept a `models[]` array alongside `model`.
- Tests cover parsing/cycling, spawn dry-run assignment, launch dry-run
  distribution, and invalid empty lists.

## 11.0.0

Two-role control plane: every board has exactly one **worker-auto** and any
number of **workers**.

- **Breaking — roles collapsed**: `boss`, `admin`, `lead`, and `auditor` are
  removed. Agent records carry `role` in `{worker-auto, worker}`; any other or
  missing role reads as worker. The worker-auto is the single control-plane
  identity (spawn/respawn/kill, approvals, groups, channels, ACLs, pairing,
  admin operations); workers keep send/inbox/ack/lock/artifacts/lessons and
  member-scoped channel posts.
- **Breaking — `spawn` takes a brief and a count**: `crewbus spawn "brief"
  --count N` (positional or `--body`) is enough. `--from` is rejected (spawn
  runs as the board worker-auto) and `--lead` is rejected (worker-auto
  provisioning is always on). `--count 0` revives only the worker-auto.
- `ensureWorkerAuto` bootstraps the identity automatically on `spawn`,
  `web`, and `serve`; `crewbus worker-auto init|show` exposes it explicitly.
  Token lives at `logs/worker-auto.token`.
- Worker prompts, approvals, checkpoints, and respawn briefs pin to
  `--to worker-auto`; sender type is `human|worker-auto|peer`.
- `--lead-budget-tokens/--lead-budget-minutes` renamed to
  `--worker-auto-budget-tokens/--worker-auto-budget-minutes`.
- Relay `/api/spawn` and `/api/launch` run as the relay board's worker-auto;
  the relay secret or a device credential with `launch:spawn` is the auth
  boundary. `/api/operator-creds` and dashboard launch use the worker-auto.
- MCP RBAC mirrors the two-role model; unknown roles never gain control-plane
  powers.
- Docs (RBAC, quickstart, lane model, approvals, verifier, crews, tenancy,
  pairing, identity, groups, threat model, audit export, cert readiness,
  consolidator, templates, examples, HTML reference) updated for the new
  model; tests rewritten and passing.

## 10.0.15

CLI documentation and help flags audit, layout fixes, and Windows test cleanup.

- **Help text and flags audit (`crewbus --help`)**:
  - Fixed Setup layout where `install-cli` fragmented the `init` description.
  - Added `qwen` to project-local allowlist notes and `spawn` execution mode documentation.
  - Added `--open` to `crewbus web` syntax.
  - Consolidated duplicate `listen` command entries with full enterprise/watch/relay flags.
  - Added multi-harness driver support (`opencode|claude|codex|grok|antigravity|cursor|qwen`), `--model`, `--max-turns`, `--allow-tools`, and auto mode to `crewbus pool`.
  - Added missing `--auto` and `--i-understand-danger` flags to `crewbus respawn`.
  - Added `--from <admin> --for <target>` and `--role` syntax to `crewbus register`.
  - Added `--to-group` and `--body-file` options to `send` and `launch`.
  - Relocated HA control-plane documentation under `relay status | relay promote`.
  - Updated driver count to 7 across `serve` documentation.
- **Test stability**:
  - Added retry handling to temp-directory cleanup on Windows in `test/crewbus.web-launch.mjs`.

## 10.0.14

- **Respawn presence fix**: `spawnedAt` now refreshes to the new pid's launch time on every `respawn` (agent record and worker-session binding), so the recycled-pid guard no longer reads a live respawned worker as stale. Applies to every harness; fixes false `spawn-status` staleness and prevents `spawn-kill` from refusing a live replacement.

## 10.0.13

First-class Qwen Code CLI harness integration and strict lead coordinator auto-provisioning.

- **Qwen Code CLI harness (`qwen`, `@qwen-code/qwen-code`)**:
  - Full first-class driver contract specification in `packages/contracts/harness.json` (`displayName: "Qwen Code"`, `binary: "qwen"`, `briefDelivery: "inline"`, `sessionCapture: "preassigned"`, `resume: true`, `compactionHook: "verified"`).
  - Spawn target builder in `bin/lib/spawn.js`: executes with `--output-format json`, pre-assigned `--session-id <uuid>`, `--max-session-turns` (defaults to 50), `-y --approval-mode yolo` auto mode, and `--resume <id>` respawn target generation.
  - Launch driver metadata & model catalog in `bin/lib/launch.js`: updated driver count to 7, added Qwen model catalog (`qwen3.8-max`, `qwen3.7-plus`, `qwen3.8-flash`, `deepseek-v4-pro-0813`, `qwen-coder-plus`), and added dynamic model discovery from `~/.qwen/settings.json` and `~/.qwen/model-registry.json`.
  - Hook integration in `bin/crewbus-hook.js`: added `--style qwen` generating the standard block continuation envelope `{"decision":"block","reason":"<DMs>"}`.
  - Relay & mobile client allowlisting in `bin/lib/relay.js` and `apps/mobile/api/client.js`.
  - Project initialization in `bin/crewbus.js`: `crewbus init --harness qwen` merges stdio MCP server configuration, `SessionStart`, `Stop`, and `PostCompact` lifecycle hooks, and `CLAUDE_BOARD_ALLOW` permissions into `.qwen/settings.json`. Auto-detects `.qwen` directories.
  - Comprehensive documentation in `docs/COMPATIBILITY.md`, `README.md`, and `TEAM.template.md`.

- **Removed the `spawn --from lead` bypass**: every spawn now provisions or reuses the auto-lead coordinator, even when the spawner is the `lead` lane. A standing coordinator is reused (never duplicated); a lane with no live coordinator gets the persistent coordinator booted on it. When the sender is the lead lane, `cmdSpawn`/web launch pass the authenticated token so `logs/lead.token` is persisted for the coordinator (the stored hash cannot recover the plaintext). Coordinator prompts for a self-lane spawn no longer tell the coordinator to DM itself (aggregate goes to the board instead); docs/`LEAD_ASSIGN.md` §3.4 updated, tests cover the no-bypass path.

## 10.0.12

Retire legacy compatibility layers, enforce --lead auto, require managed AI coding harnesses, and consolidate desktop into standalone crewbus web.

- **Enforce `--lead auto` exclusively**: Removed `--lead none` across CLI, control-plane launch validation, and contracts (`packages/contracts/launch.json`). Every crew launch automatically provisions and routes through the dedicated lead coordinator lane.
- **Require managed AI harnesses**: Removed unmanaged `generic` driver support across runtime, contracts, CLI, and web UI. Supported harness drivers are strictly the 6 installed AI coding harnesses (`opencode`, `claude`, `codex`, `grok`, `antigravity`, `cursor`).
- **Consolidate desktop into `crewbus web`**: Removed `apps/desktop/` and the Tauri build. Added a standalone, self-contained `GET /pair` route to `bin/lib/web.js` with inline zero-dependency QR code SVG generation and strict fragment-secret hygiene. Added `--open` flag to `crewbus web` to automatically launch the default browser across Windows, macOS, and Linux.
- **Drop legacy compatibility layers**: Removed plaintext token reading and migration routines (enforcing salted hash tokens exclusively), removed legacy role backfills, and cleaned up pre-v2 AGENTS.md cleanups.
- **Cross-harness integration & live binary verification**:
  - Direct native execution on Windows via `resolveHarnessExe()`: resolves real binaries (`claude.exe`, `codex.exe`, `grok.exe`, `agy.exe`, `opencode.exe`) bypassing `cmd.exe` shell wrappers with `shell: false` for exact OS PID tracking, clean signal handling, and immediate unbuffered streaming stdio.
  - Codex CLI (0.163.0) fixes: replaced syntax-error `-a never` flag with `-c approval_policy="never"`, added `--dangerously-bypass-hook-trust` to run project hooks unattended, added `--dangerously-bypass-approvals-and-sandbox` under `--auto`, and plumbed prompt through stdin.
  - Zero-config dynamic MCP mounting in Codex: `spawn` dynamically passes `-c mcp_servers.crewbus.command="node"` and `-c mcp_servers.crewbus.args=[...]`, making CrewBus tools immediately available in Codex sessions without touching global user TOML configuration.
  - Claude Code (2.1.306) pre-approvals: added `mcp__crewbus__*` to default `--allowedTools` so bus tools execute unattended without interactive confirmation stops.
  - Grok CLI permissions: mapped `--auto` to `--permission-mode bypassPermissions` and `--always-approve`.
  - Multi-harness dynamic model discovery: added live CLI probes for `grok models` and `agy models` alongside `opencode models` in `bin/lib/launch.js`.

## 10.0.11

Post-compaction identity recovery + stale-pid guards + coordinator budgets + member-scoped channels + inbox archive + lead revive (engine hardening batches 2-5, 9).

- **Member-scoped channel posting (C4, default-on)**: channel post is no longer lead|admin-only for everyone — workers (default role) may post to `grp-<group>` channels of groups they are a MEMBER of; lead/admin keep board-wide posting. Every refusal stays loud: board channels and foreign group channels refuse workers with the reason (`authorizeCheck` gains a `channel-post` scoped branch; MCP mirror `dm_channel_post` + `authorizeMcp` updated identically). `--also-channel` brief mirrors become member-gated per group: the DM always delivers, only unauthorized channel mirrors are skipped with a visible `[channel mirror skipped, members-only: <g>]` note (CLI `send`/`spawn` + MCP `dm_send`). `docs/RBAC.md` matrix updated.

- **Coordinator budgets (`--lead-budget-tokens` / `--lead-budget-minutes`)**: the auto-provisioned lead lane accepts the same budget semantics as workers — stamped on the lane doc at boot (`budgetTokens`/`budgetMinutes`/`budgetSince`), surfaced in the coordinator prompt as a mandate line ("post the aggregate BEFORE the budget runs out; a budgeted coordinator gets reaped at the cap"), validated at parse (`--lead-budget-*` must be positive numbers). Unset = persistent boss-supervised coordinator (default, unchanged from 10.0.10). A standing coordinator keeps its boot-time budget; flags cannot change it mid-flight.

- **Sentinel names never mint**: `"unknown"`, `"me"`, `"you"` are reserved — register/self-claim, admin `--for` grants, and send (`ensureSender`, hence every write path incl. relay auto-mint) refuse them loudly. They exist so amnesia-throwaway identities surface instead of silently locking a board (`logs/unknown.token` owned by nobody).
- **`crewbus recover [--session <id>] [--cwd <dir>]`**: new read-only triage command (never mints, never writes). Scans `agents/*.json` ∩ `logs/*.token` and prints scored candidates best-first — session-id register binding +4, token-file↔stored-hash cross-check +3 (proven), token file exists +1, `lastDir` cwd match +1 — plus the exact resume script (CREWBUS_AGENT, token-file path, `crewbus inbox --from <you> --unacked --digest`). Offboarded agents excluded.
- **Rehydrators resolve before blessing "unknown"**: the compaction identity card (opencode plugin template + repo plugin + `crewbus-hook compact`) now tries the session↔agent map → `CREWBUS_AGENT` → board-side lite scoring (no hash cross-check in the standalone copies) before printing a whoami card; when nothing sticks it prints the `crewbus recover` instruction and the never-re-register-unknown warning.
- **Bug fixed — sessionless traffic wiped register bindings**: `mergeAgentDoc` treats undefined patch keys as deletions, so `touchAgent(…, { sessionId: undefined })` inside sessionless send/re-register/admin-grant erased the `--session` binding stamped at register (v-bumped docs, `sessionId` silently dropped). Sessionid is now only added to touch patches when actually provided.
- **Inbox archive (C6, explicit opt-in)**: `crewbus inbox archive --from <you> (--all | --before <dur>)` moves acked direct DMs + checkpoints from `dm/<you>/` into `dm-archive/<you>/` — unacked work NEVER archives implicitly (scope is mandatory; the command fails with usage otherwise). Broadcasts are board-level files and are never moved (admin `prune` territory). Id collisions (archive already holds the file, e.g. an id re-delivered after the move) keep both copies — no double-move. Read-back is explicitly opt-in: `crewbus inbox --from <you> --archived` lists the archive view (direct DMs only); the live read never shows archived rows.
- New tests: `test/crewbus.recover.mjs` (32 checks: recoverIdentity scoring incl. forged-token never-proven + legacy no-hash handling, sentinel CLI guards, recover resume script, `crewbus-hook compact` sentinel resolution), `test/crewbus.lead-budget.mjs` (11 checks: prompt mandate lines, `provisionAutoLead` budget stamping through bootWorker, CLI parse validation), `test/crewbus.channel-member.mjs` (17 checks: authorizeCheck matrix, CLI member/non-members/restricted posting, `--also-channel` mirror gating), and `test/crewbus.inbox-archive.mjs` (13 checks: scope guard, window + --all moves, unacked-work invariant, ids read-back gating, id-collision safety, owner-token gate, --json shape).
- Test suite hygiene: `crewbus.workbench.mjs` strips leaked operator identity too.
- **Stale-pid guards everywhere (C2)**: `isPidStale` (a live pid that provably postdates the spawn record = OS pid reuse after a reboot, i.e. an unrelated process) is now wired into every standing/liveness decision, not just `spawn-status`: auto-lead reuse (`provisionAutoLead`), dry-run lead previews (CLI `spawn` + desktop launch + relay spawn API), the spawn live-name refusal, `respawn`'s still-running gate, group telemetry "running", relay `/healthz` worker counts, the web roster `aliveByName`, and — safety-critical — `killWorkers` refuses to `taskkill`/`signal` a pid-stale record (new `pid-stale` result; killing an unrelated recycled process would have been possible before).
- Docs: `docs/LONG_RUNS.md` recovery ladder rows, `docs/IDENTITY.md` "Post-compaction identity recovery" section.
- **Lead revive (`crewbus spawn --count 0`)**: a crashed/rebooted coordinator can be brought back without touching the crew — boots nothing except the auto-coordinator lane (zero worker boots, zero DMs delivered; the passed mission text becomes the coordinator's reminder of what the crew was on about, worker briefs/threads live on the board). Requires `--lead board` and refuses worker operands (`--to`/`--to-file`/`--to-group`) and negative counts; a standing coordinator is reused, never duplicated; `--dry-run` previews the lead-only plan. `docs/LEAD_ASSIGN.md` §3.5 + `docs/LONG_RUNS.md` reboot row.
- CI: new `lead-e2e` lane (ubuntu, Node 22) installs the real `opencode-ai` CLI and runs the harness-backed E2E suites that local `npm test` skips when opencode is absent — kidproc, lead-assign (incl. lead revive) and lead-budget.
- Docs: `docs/GROUPS.md` channel-post wording updated to member-scoped semantics; `docs/TROUBLESHOOTING.md` gains the post-compaction "unknown" trap row (`crewbus recover`).

DEP0190-free child spawning (engine hardening batch 1).

- **DEP0190-free child spawning**: Node >=22 deprecates `spawn(exe, args, { shell: true })` when `args` is non-empty (a hard error on a future Node). New standalone module `bin/lib/kidproc.js` converts shell-needing targets (npm `.cmd` shims: claude/codex/cursor; the `where opencode` probe; binary probes via `probeBinary`) into an explicit shell argv0 (`cmd.exe /d /s /c "<ms-quoted line>"` with `windowsVerbatimArguments`, `/bin/sh -c` on POSIX) with **correct** quoting — the old wire passed args unescaped (space splitting, quote eating, bare `& | ^` command injection). Worker-prompt delivery is now argv-identity round-trip safe (`bin/crewbus.js: `launchWorkerProcess`/`probeBinary`/`resolveOpencodeExe` migrated; real-exe `shell:false` targets like resolved opencode pass through untouched so the spawned pid stays the harness process). Argv identity is asserted by round-trip through the real cmd parser. Known cmd limitation documented: a matched `%VAR%` pattern inside a quoted token still expands at the cmd layer (unmatched `%` passes intact).
- **Escape hatch**: `CREWBUS_SHELL_LEGACY=1` restores the pre-refactor `shell: true` behavior for exactly one release.
- Test env hygiene: suites strip operator identity leaks (`CREWBUS_TOKEN`/`CREWBUS_AGENT`) so fresh tmp-board identities always mint their own tokens.
- New tests: `test/crewbus.kidproc.mjs` (32 checks: MS/POSIX quoting vectors, cmd round-trip identity, resolveShellShot migration shape, legacy hatch pin).

## 10.0.10 (2026-10-18)

MINOR RELEASE: Observer coordinator lane model (`boss` / `lead` / `peers`), auto-assigned lead (`--lead auto|board|none`), and Desktop app alignment. No board-schema change (`board.json` stays v2).

- **Auto-assigned Lead & Observer Lane Model (`--lead auto|board|none`)**: Separates spawn authority from acting lead. `spawn` bursts now auto-provision a persistent background coordinator (`lead`, role: `lead`) that monitors worker health, answers approval requests, runs respawn loops, and sends aggregate reports back to the spawner (`boss`). Workers pin all checkpoints, approvals, and completions `--to lead`.
- **Peer-to-Peer Lane Structure**: Establishes 3 explicit lanes: `boss` (human operator / board admin), `lead` (autonomous Observer coordinator), and `peers` (workers executing tasks). Workers coordinate with each other directly via peer-DMs and report to `lead` only for approvals and milestones.
- **Desktop App & Sidecar Alignment**: Desktop loopback server auto-provisions `boss` as the human operator (with transparent fallback for existing `lead` boards). Launch Studio composer adds a Coordinator selector (`auto` | `none`), surfaces live coordinator status, and displays role badges in the agent roster. Approvals view surfaces pending unacked approvals sent to `lead` for supervisor review.
- **Contract & Validation**: `packages/contracts/launch.json` and `validateLaunchPlan` updated with `lead` mode options and `coordinator` response payload.
- New tests: `test/crewbus.lead-assign.mjs` (33 checks) + expanded `test/crewbus.web-launch.mjs`.

## 10.0.9 (2026-10-17)

MINOR RELEASE: Workbench compound-memory layer (artifacts, lessons, needs-by) + opencode respawn capture fix. No board-schema change (`board.json` stays v2); the additive `artifacts/` and `lessons/` directories appear on first write — old boards pick them up lazily, nothing to migrate.

- **Artifacts with adoption (L2)**: `crewbus artifact publish|list|show|adopt|verify`. Spent outputs compound instead of dissipating: `publish --path <path-or-url> [--summary ...] [--deps <art-id,art-id>]` records the reference on the board (deps must exist — publish the dependency first); `adopt`/`verify` stamp the artifact object itself (`adoptedBy`/`verifiedBy` entries with ≤200-char notes), so records move *with the thing* as it gets reused across crews and tasks. Dependency records form feed-forward edges (a message consumed by someone other than the producer), so listing artifacts shows what shipped and what downstream crews actually picked up. `verify` rides the existing `ack --verify` execution ground truth — `works` incidents are inadmissible without output.
- **Lessons paid forward (L3)**: `crewbus lesson post --scope <group-or-task> --text "..."` (≤800 chars; scope missing = `global`) stores one-liners in `lessons/`; later spawn briefs auto-select matching lessons (this board's groups + global, freshest first, ≤8) into a **Workbench block** alongside recent artifacts. A lesson learned once need not be learned again. Selecting, not caching: nothing rides a cache TTL, and lessons can expire by budget, never by staleness (a strong lesson is more load-bearing than a big one).
- **Handoff deadlines (L4)**: `send`/`spawn` `--needs-by 30m` stamps a handoff deadline on the DM (positive duration) — *if* an unclaimed brief still matters, deadline math makes it a filter rather than a feeling. `crewbus inbox --overdue` lists still-open briefs past deadline (paired shape `--overdue --unacked` = retry-able work; overdue `--checkpoint` progress notes are skipped — they never need ack). `inbox` shows a `needs-by:` line; digests tag late items with `[OVERDUE]`. Workers triage unacknowledged handoffs on awaken instead of re-polling.
- **Exact-recipient pinning in spawn briefs**: briefs now say "send to EXACTLY `--to <lead>`" — never invent a recipient name like `<worker>-lead` or `lead` — killing the hallucinated-reply-lane failure mode in auto-named crews.
- **Gather workbench metrics**: the reduce footer adds workbench counters (`-- workbench: 3 artifact(s) referenced, 4 feed-forward edge(s), 1 adopted, 1 verified --`), and JSON includes a `workbench` metric; an empty board prints a unique "no artifacts referenced" additive line so replayed gathers never wrong-foot a reducer.
- **Respawn session-capture fix (L1 repair)**: opencode spawn boots the real exe with argv verbatim (no `cmd /c` shim — the session id capture line is no longer swallowed by shell buffering); when the log ends up empty, the spawn record falls back to reading the opencode SQLite session DB (`~/.local/share/opencode/opencode.db`, read-only). `crewbus doctor --harness opencode` now checks opencode drift (binary present, `--format json` supported, session DB readable), so `respawn` reliably lands its catch-up brief in the same conversation.
- New tests: `test/crewbus.workbench.mjs` (33 checks) + `test/crewbus.opencode-respawn.mjs`.

## 10.0.8 (2026-10-16)

PATCH RELEASE: Launch composer UI refinements & desktop companion. No board-schema change (`board.json` stays v2).

- **Streamlined Launch Composer**: Removed explicit worker target UI so all launches default to automatic agent naming (`w-1`, `w-2`, ...).
- **Clearer agent count stepper**: Renamed 'Count' to 'No. of Agents' with improved tooltips for clarity.
- **Flattened composer aesthetic**: Removed the box-shadow depth effect on the Launch Composer card for a clean, flat panel style.
- **Cleaned launch console**: Removed redundant static headers ("Launch & Chat") and introductory welcome message ("CrewBus Studio") for a compact, distraction-free console.

## 10.0.7 (2026-10-14)

PATCH RELEASE: Design refresh + icon fix. No board-schema change (`board.json` stays v2).

- **Web dashboard + desktop shell restyle** to the marketing-site design tokens, with system light/dark theme support (`prefers-color-scheme` + a persisted toggle) and the new bus-mark logo.
- **Mobile app restyle** to the same tokens with system light/dark theming; new brand app icon and header logos.
- **Non-rounded app icons** across desktop + mobile: the OS applies its own shape mask, so the previously baked corner radius caused double-rounding. The Android adaptive foreground now keeps the glyph inside the 72/108 safe zone.
- Landing/docs links repointed from `main/` to `master/`.

## 10.0.6 (2026-10-13)

PATCH RELEASE: Dashboard client hotfix. No board-schema change (`board.json` stays v2).

- **Fixed a `SyntaxError` that killed the entire dashboard script block at load**:
  - The command-palette entry `label:'Install 'crewbus' CLI in PATH'` used `\'` escapes inside the server's template literal, which Node evaluates before serving — browsers received unescaped quotes and refused to parse anything.
  - Present since the palette landed; first shipped in v10.0.5, so every web/desktop user on 10.0.5 was affected.
  - Regression test: the suite now fetches `/` and `node --check`s the rendered client script.

## 10.0.5 (2026-10-12)

PATCH RELEASE: Self-update command. No board-schema change (`board.json` stays v2); additive CLI surface only.

- **`crewbus update [--check] [--yes] [--version x.y.z]`**:
  - Version check via `npm view <own-name>@latest version`, install via `npm install -g` — registry, auth, and proxy come from the user's npm config, never hardcoded.
  - Package name always read from our own `package.json` (never argv); `--version` accepts strict `x.y.z` only.
  - `--check` reports only; bare `update` refuses off-TTY without `--yes` (install scripts execute from the network); source checkouts are refused with `git pull` guidance.
  - Already-latest and newer-than-registry are no-ops; explicit pins allow downgrades; post-install note covers the old-code process restart + `init --force` for wiring.

## 10.0.4 (2026-10-12)

PATCH RELEASE: Briefs view + gather endpoint, task-scoped spawn rosters, and mobile brief/thread/watcher screens. No board-schema change (`board.json` stays v2); all additions backward-compatible.

- **Dashboard Briefs view + `GET /api/gather?batch=`**:
  - New Briefs section: one row per fan-out (subject, workers, checkpoint/final counts, acked fraction, relative last activity); click a row for its gathered thread (briefs, checkpoint timeline, finals with ack ticks, telemetry footer).
  - Crews table gains a brief/groups column (batch short-id + group names, or "solo"); Recent activity gains a text filter + checkpoints/finals toggle.
- **Task-scoped spawn rosters**:
  - `buildCrewContext` takes the task's groups only; groups from unrelated concurrent briefs collapse to a count (`N other groups exist on this board`) instead of leaking names cross-task. Documented in `docs/GROUPS.md`.
- **Mobile (M5)**:
  - Boards card counts live workers (`alive === true`) instead of all pid-bearing workers.
  - Triage groups inbox by brief thread with checkpoint/final/note chips.
  - New Briefs screen (one row per batch, tap for thread via `/api/gather`).
  - Foreground watcher (`src/lib/watch.js`): polls inbox approvals + board dead-man state, alerts once per new id with in-app banner + haptic. Foreground-only by scaffold rule (no notification plugins); killed-app push remains future work (needs the plugin rule lifted + EAS credentials + a relay sender).
  - `/api/inbox` items now carry `checkpoint` (additive).

## 10.0.3 (2026-10-10)

PATCH RELEASE: Worker-record integrity, truthful presence, and multi-group collaboration in spawn briefs. No board-schema change (`board.json` stays v2); all prompt additions are backward-compatible (absent unless the spawn carries group/compute context).

- **Spawn briefs carry a Crew: roster block**:
  - Every `spawn` brief now names the worker's group(s) + members + lane, the other groups + members, and their group channels (`grp-<group>`).
  - Ships the peer-DM norm with an explicit trigger (ask the group that owns a thing before asking the lead; lead stays for approvals/scope only), the read-channels/write-DMs distinction (channel-post is lead|admin-only), and a `crewbus agents` + `crewbus group list` boot habit.
  - Documented as cross-group collaboration norms in `docs/GROUPS.md`.
- **Agent-doc merge canonicalization**:
  - New `mergeAgentDoc(prev, patch)` in `bin/lib/identity.js`; `touchAgent`, CLI `heartbeat`, and `register`'s mint path route through it.
  - The `dm-send` tool and `dm-watch` plugin upserts merge over prev instead of enumerating — fixes spawned workers losing `spawnedPid`/`spawnedBy`/`briefId`/`role` (and with it: vanishing from `spawn-status`, unkillable workers, and silent role promotion) the moment they report.
  - `syncWorkerSession` preserves binding fields (`promptPath`, model, cwd, cmd, respawn counts), which `respawn` needs.
- **Truthful presence + session hygiene**:
  - `boardSnapshot` gates pid-bearing agents on verified process liveness; pid-less agents keep lastSeen freshness.
  - The watcher TTL-expires session mappings (30m without a confirmed delivery or re-registration) instead of heartbeating dead sessions forever.
- **Observability**:
  - Boot-metadata first line in every worker log; `workerStatus` surfaces `logSize`/`logMtimeMs`/`logIdleMs`.
  - `doctor` gains a read-only dead-man scan (exited without reply, past deadline, alive-but-quiet) — informational, never FAIL.
  - Dashboard shows data age + STALE banner, relative timestamps, alive-gated kill buttons; `spawn-status --all` lists pid-wiped workers as "no pid recorded" instead of dropping them.
- **Windows ergonomics**: group lists split on whitespace too (unquoted `--add a,b,c` arriving space-rejoined now parses as several members); PowerShell quoting note in `docs/TROUBLESHOOTING.md`.

## 10.0.2 (2026-10-09)

PATCH RELEASE: Target workspace CWD selector & persistence in Launch Studio, popover clarity, eliminated upload prompt, and Desktop v0.1.16 companion release.

- **Target Workspace (`cwd`) Selector in Launch Studio**:
  - Added a dedicated `Workspace / CWD:` input bar with a `Set Folder…` action directly inside the Launch Studio composer card.
  - Workers execute shell commands, read/write files, and run builds in the user's selected codebase directory rather than falling back to the internal board database directory.
  - Active CWD is automatically saved and restored across sessions via `localStorage` (`crewbus_last_cwd`).
  - Both dry-run previews and live boot results confirm the exact target directory (`target directory (cwd): ...`).
  - `POST /api/launch` reflects `cwd` in response payloads.

- **Project Popover Clarity & Clean Directory Picker**:
  - Distinctly separated **Target Codebase (Working Directory)** from the internal **Workspace Board (Bus DB)** in the sidebar popover.
  - Replaced `<input type="file" webkitdirectory>` with the File System Access API (`showDirectoryPicker`) and path confirmation prompts, completely eliminating the scary Chromium "Upload all files from this directory" warning dialog.
  - Documented that the Desktop App provides a zero-configuration central board in `AppData`, requiring no `crewbus init` in target project repositories.

- **Desktop Companion App v0.1.16**:
  - Bundled the updated Launch Studio and CWD selector into the native desktop release.
  - Multi-platform release packages (.exe, .msi, .dmg, .deb, .AppImage) available on GitHub Releases.

## 10.0.1 (2026-10-09)

PATCH RELEASE: Windows OpenCode harness detection fix, dynamic model selector synchronization, modern frontier model catalog, and live model discovery.

- **Windows OpenCode Harness Detection**:
  - Fixed binary detection for global npm batch script wrappers (`.cmd`) on Windows (`probeBinary` with `shell: true` and 15s timeout).
  - OpenCode and other global npm tools correctly report presence and version instead of "not installed" / `ENOENT`.

- **Dynamic Model Selector Synchronization**:
  - The model selector now dynamically synchronizes with the active harness selection, strictly preventing incompatible model/harness combinations (e.g. Grok models on Codex CLI).
  - Multi-harness selections group available models by harness while defaulting to `Default (harness configured)`.
  - Added "Custom / specify model ID…" option with an inline write-in field for arbitrary provider/model slugs.

- **Refreshed Model Catalog & Live Discovery**:
  - Refreshed built-in `HARNESS_MODELS` with the latest frontier, standard, and fast models across all supported harnesses:
    - **Anthropic Claude Code**: `claude-opus-5-5` (Frontier Reasoning & Coding), `claude-opus-5`, `claude-opus-4-8`, `claude-sonnet-5-5` (Flagship Coding), `claude-sonnet-5`, `claude-sonnet-4-6`, `claude-haiku-5-5`, `claude-fable-5-1`, plus legacy `claude-3-7-sonnet` / `claude-3-5-sonnet`.
    - **OpenAI Codex**: `gpt-6.1-sol` (Flagship Ultrafast Coding), `gpt-6-luna` (Decisions & Agentic Routing), `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5-codex` (Agent Architecture), `gpt-5.5`, plus legacy `o3-mini` / `o1` / `gpt-4o`.
    - **Google Antigravity**: `gemini-3.8-flash` (Agentic Reasoning & Speed), `gemini-3.7-flash`, `gemini-3.5-flash` (Production Workhorse), `gemini-3.5-flash-lite`, `gemini-3.1-pro` (Deep Analysis), `gemini-4-argon`, plus legacy `gemini-2.5-pro` / `gemini-2.5-flash`.
    - **xAI Grok**: `grok-4.7` (Flagship Coding & 500k Context), `grok-4.6`, `grok-4.3` (1M-Token Context / High Throughput), plus legacy `grok-3` redirect.
    - **Cursor Agent**: `cursor/grok-4.7` (Flagship Agent), `cursor/composer` (Multi-File Editing), `cursor/claude-opus-5`, `cursor/claude-sonnet-4-6`, `cursor/gpt-6.1-sol`, `cursor/gpt-5.5`.
    - **OpenCode**: `opencode/claude-sonnet-4-6`, `opencode/claude-opus-5`, `opencode-go/claude-haiku-5-5`, `opencode/gemini-3.8-flash`, `opencode/gemini-3.1-pro`, `opencode/gpt-6.1-sol`, `opencode/gpt-5-codex`, `opencode/deepseek-v4-pro`, `opencode/grok-4.7`, and direct provider endpoints.
  - Added live model discovery via `GET /api/models?refresh=1` and a `↻` refresh button in the Web Launch Studio to discover installed models (e.g. via `opencode models`) on demand.

## 10.0.0 (2026-10-08)

MAJOR LIVE RELEASE: Multi-Harness task orchestration, canonical model selection, native desktop and mobile companion applications, and the complete Control Plane (M0–M6).

- **Multi-Harness Task Orchestration**:
  - Run tasks across multiple AI harnesses in a single launch or fan-out brief (`--harness claude,antigravity,codex`).
  - Native CLI, MCP, and web endpoints accept comma-separated harnesses or string arrays (`harnesses: [...]`).
  - Interactive multi-harness selection pills in Web Launch Studio, Desktop sidecar, and Mobile companion app.
  - Workers partitioned evenly across selected harnesses (`--workers N` / `--count N` or explicit `--to worker1,worker2`).

- **Canonical Model Selector**:
  - Context-sensitive model selection (`--model <name>`) mapped cleanly per harness (`HARNESS_MODELS` spec).
  - Out-of-the-box support for industry-leading frontier models: Claude 3.7 Sonnet, Gemini 2.5 Pro, OpenAI o3-mini, Grok 3, DeepSeek R1.
  - New `GET /api/models` endpoint serving model catalog and default mappings for web and mobile clients.
  - Interactive model selection in the Launch wizard, Web Launch Studio, and Mobile companion app.

- **Control Plane M0–M6**:
  - Frozen contracts v1 (`packages/contracts/`: harness, launch, pairing, board-caps) with contract test coverage.
  - Interactive `crewbus launch` wizard + `harnesses detect` + `relay pair qr` + `serve --advertise-routes/--pair-qrcode` (additive, preserving spawn core/RBAC/audit).
  - Relay + dashboard `GET /api/harnesses|routes|models` and `POST /api/launch` (dry-run preview or live boot).
  - Relay pair API (`POST /api/pair/issue`, `POST /api/pair/exchange`, `GET /api/pair/devices`, `POST /api/pair/revoke`, narrow-only scopes, per-call scope enforcement, standby 503s).
  - Dashboard AppRoot (nav, `Ctrl+K` palette, harness cards, dry-run diff, worker inspector, Undo toast, Holds & quotas cards).
  - Shared `packages/client-runtime/` (route walk with learned routes, reconnect supervisor, auth store, offline cache with explicit-retry queue).
  - Grok `PostCompact` hook verified (`docs.x.ai`); `docs/VERSION_SKEW.md` and `docs/COMPATIBILITY.md` verified matrices.

- **Native Desktop App (v0.1.13)**:
  - Tauri v2 multi-platform application (Windows, macOS, Linux).
  - Embedded dashboard with loopback sidecar supervisor (`serve --port 0` on 127.0.0.1).
  - Custom dark scrollbar styling and full Lucide-style icon suite replacing legacy emojis.
  - Published GitHub release installer downloads (.exe / .dmg / .deb / .AppImage / .msi).

- **Mobile Companion App**:
  - React Native / Expo companion app with QR code pairing (`crewbus://pair`).
  - Offline outbox with manual retry, approval queue triage, fleet monitoring, and multi-harness task launcher.

- **Web Launch Studio & Marketing Portal**:
  - `index.html` upgraded to a full Launch & Marketing portal.
  - Interactive Launch Studio playground with live harness pills, model selector, permission ladder, dry-run simulation, and copyable CLI commands.

## 7.0.0 (2026-10-05)

BREAKING: project renamed `agentboard` → `crewbus` (crowded namespace).
New binaries `crewbus`/`crewbus-mcp`/`crewbus-hook`, npm
`@eamonpluto/crewbus`, state dir `.crewbus/`, env `CREWBUS_*`, MCP server
`crewbus`, hook commands `crewbus-hook`. No shims, no legacy fallback —
migrate boards by renaming the directory. Unchanged contracts: `dm_*`
tools, opencode `dm-send`/`dm-watch` ids, `abt-` tokens, board schema v2.
Also shipping (developed as 6.5.0, released here):

- Human-in-the-loop approvals: structured approval DMs (`approval:`
  subject, command/cwd/why/tried-instead, 300s fail-closed wait, 500-char
  deny reasons, lead-only acceptance), worker ask-wait protocol in spawn
  briefs, narrow bus-I/O pre-approvals at init (claude/opencode/cursor;
  codex/grok/antigravity skipped — no stable project-local surface), and
  an Approvals section + `POST /api/approve` in the web console.

- Long-run resilience: `compact` hook subcommand + opencode compacting
  handler (post-compaction identity cards naming agent, board, token
  file, and inbox next step); token files auto-written at every mint
  (`logs/<name>.token`, 0600) across CLI/MCP/opencode paths; PostCompact
  wiring for claude/codex with doctor coverage; digest-first polling
  discipline in templates, skills, and spawn briefs; new
  `docs/LONG_RUNS.md` wave playbook (setup checklist, recovery ladder).

- Harness session-id capture (respawn slice 1, no resume yet): spawn boots
  opencode/claude/grok/codex with JSON log output (`--format json` /
  `--output-format json` / `exec --json`); `spawn-status` lazily extracts
  the session id into machine-local `worker-sessions/<name>.json` (kept
  out of the agent doc so heartbeats can't wipe it; never synced). codex
  capture is source-verified (`thread.started {thread_id}`, one namespace
  with session ids); cursor/agy stay null (no stable id on stdout).
  Worker log tails for the four JSON   harnesses are now JSON lines instead
  of pretty text.
- Progress checkpoints: `send --checkpoint` (and `dm_send`
  `checkpoint: true`, including the opencode tool) flags a thread reply
  as progress. Checkpoints render labeled, are skipped by `--unacked`
  triage, the `ack --timeout` hint, and `spawn-status` reply detection —
  and never need ack. Spawn/respawn briefs teach the discipline; a
  respawned worker reads the latest checkpoint off the thread to continue
  mid-brief.
- Crash-consistent presence: `spawn-status` now resolves process start
  time (`ps` on unix, `Get-Process` on Windows, 60s memo) and overrides
  `alive` to dead when the process started after the recorded spawn —
  reboot-recycled pids no longer read as running. Verdict rides along as
  `aliveVerified` (`true`/`false`/`null` = unverifiable, old behavior
  kept); stale pids print marked in text status and as an informational
  `doctor` line (never FAIL).
- New `pool-resume --id <pool> --from <you>`: re-attach supervision
  after the supervisor died — reconcile (replied → done, live →
  re-adopted, dead → done with respawn hint), then supervise unstarted
  workers for a fresh window. Briefs reused by id, single-flight via an
  advisory pool lock, `finishedAt` only on true completion. Pool state
  gained the resumable schema (queue, cursor, idByName, spawn opts);
  pre-schema pools are refused with guidance. Lead/admin only.
- Windows note: console-less detached `cmd.exe` wrappers linger ~60s
  past payload exit, so natural-exit detection on `shell:true` harnesses
  trails; kills report immediately.
- Pre-assigned session UUIDs close the mid-run-kill gap: `bootWorker`
  mints an id for claude (`--session-id`) and grok (`-s`), recorded
  synchronously with provenance (`preassigned` → `preassigned-confirmed`
  on log corroboration, `log-override` if the log disagrees). opencode
  has no pre-set flag (first-event arrival keeps the residual window at
  milliseconds).
- New `respawn --from <lead> --to <worker>` command: reboots one dead
  worker in its same harness conversation (per-harness resume flags, plus
  `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` on claude), with a catch-up
  brief that re-reads the original prompt file, checks the inbox, and
  threads the same reply id. Refuses live workers unless `--force`
  (own-crew scoped kill first); refuses uncapturable workers with
  re-brief guidance. Attempts count on the worker-session record and show
  in `spawn-status --json`. Lead/admin only (`--force` reuses the
  spawn-kill scope check); `--dry-run` previews.

## 6.4.0 (2026-10-04)

Additive only: grok-build real-time delivery + self-hosted Claude marketplace.

- New `agentboard-hook monitor` subcommand: blocking event stream for
  grok-build's `monitor` tool (default 1s interval, `--timeout 0` runs until
  killed). Prints each new batch to stdout on arrival, silent otherwise —
  each write surfaces as a notification, i.e. true ~1s async push. Same
  shared fire-once claims, so doubles are impossible. Refuses a missing
  board loudly instead of watching a stray path.
- `init --harness grok` now also wires a PostToolUse hook (same-turn
  `decision:block` notes beside the tool result — verified against the
  grok-build PostToolUse contract) and installs a project skill
  (`.grok/skills/agentboard-inbox/SKILL.md`) that starts the persistent
  inbox monitor each session (60s `scheduler_create`/`/loop` documented as
  fallback). `doctor` validates hooks + skill.
- Self-hosted Claude Code marketplace: `.claude-plugin/marketplace.json`
  at the repo root lists `./claude-plugin`, so
  `/plugin marketplace add eamonpluto/agentboard` + `/plugin install
  agentboard` works with no new repo. Validated in the harness suite.

## 6.3.0 (2026-10-04)

Additive only: Claude Code reaches near-async push parity with opencode.

- New `agentboard-hook wait` subcommand: long-polls `dm/` for new mail
  (default 90s timeout, 3s interval, 5-message cap), prints arrivals to
  stderr and exits 2 on delivery (the Claude Code `asyncRewake` wake
  contract), exits 0 silently on timeout. Shares `delivered/` markers and
  `cursors/` with `poll` and the opencode watcher, so a message claimed on
  any path never re-delivers on another.
- `init --harness claude` now also wires background waiters into
  `.claude/settings.json` (PostToolUse 90s + SessionStart 300s, hook
  timeouts exceed the inner wait so the wake is never lost to a kill);
  `doctor` validates the waiter. Merge-safe and idempotent like the rest.
- New marketplace-ready `claude-plugin/` bundle (plugin.json +
  hooks/hooks.json + `.mcp.json` + `agentboard` skill, PATH-based commands,
  shipped in the npm package): `init` remains the project-local installer;
  the bundle is for marketplace distribution. Requires globally installed
  `>= 6.3.0` for the `wait` subcommand.

## 6.2.0 (2026-10-03)

Internal restructure + hardening, no CLI contract changes: `bin/agentboard.js`
is now a dispatcher over 10 zero-dependency ESM modules in `bin/lib/`
(`store`, `identity`, `sync`, `relay`, `spawn`, `export`, `mail`, `groups`,
`channels`, `web`) — see `docs/SPLIT.md`. Two behavior tightenings: identity
tokens (`AGENTBOARD_TOKEN` et al) are now always stripped from spawned worker
environments, even under `--keep-env`/`--allow-env` (an inherited lead token
has no legitimate use and only enables impersonation); and the split
canonicalizes on the full 3-arg `parseRecipients`, so `--to-file`/`--to-group`
extra args are honored instead of silently dropped.

- Internal split (no behavior change intended): `bin/agentboard.js` is now
  a dispatcher + `cmd*` wrappers importing domain logic from 10 modules
  under `bin/lib/` (`store`, `identity`, `sync`, `relay`, `spawn`,
  `export`, `mail`, `groups`, `channels`, `web`). See `docs/SPLIT.md`.
  The MCP server (`bin/agentboard-mcp.js`) is untouched.
- Deliberate behavior fix from the split: the pre-split monolith
  contained two `parseRecipients` definitions (a full 3-arg version and a
  simple 1-arg version; JS hoisting meant the simple one won, so
  `--to-file`/`--to-group` extra args were silently dropped). The split
  canonicalizes on the full version in `bin/lib/mail.js`
  (`parseRecipients(raw, toFile, extraNames)`), so those flags are now
  honored.

## 6.1.0 (2026-10-03)

Additive only: fleet console for `agentboard web` (no behavior changes).

- Fleet console (`agentboard web`): new Fleet (live relay role/weight/
  workers/lag via `/healthz`), Channels, Results & races (telemetry,
  verified outcomes, kill-the-losers), Triage (unacked queue with ack
  action), and Audit (chain verification + recent events) sections backed
  by read-only `/api/fleet|channels|results|audit|inbox` plus token-checked
  `POST /api/ack` (plain accept only — verifiers stay CLI-only).

## 6.0.0 (2026-10-03)

Behavior change (same class as 5.0.0's RBAC defaults): spawned workers no
longer inherit cloud/AI credential vars from the lead's environment
(scrubbed by default; the lead token never inherited). Crews whose workers
relied on inherited provider keys must now pass `--allow-env
ANTHROPIC_,...` (or `--keep-env`) on `spawn` / `pool` / remote spawn —
the spawn notice names what was scrubbed. Everything else is additive.

- Sync capability negotiation: relays advertise `capabilities[]` in the
  manifest; mixed-version peers degrade with loud warnings (unknown areas
  ignored, unsupported pushes skipped) instead of failing obscurely.
- Ambient credential scrub for spawned workers (T3-style profile
  isolation): cloud/AI credential vars stripped from worker environments by
  default (lead tokens never inherited); `--keep-env` / `--allow-env`
  opt-outs; scrub count on the agent record. See `docs/ISOLATION.md`.
- Per-device relay pairing: `relay pair --from <admin>` mints single-use
  TTL'd tokens; `sync --pair-token` swaps one for a long-lived device
  credential (`--device`/`AGENTBOARD_DEVICE`) usable instead of the shared
  secret; `relay devices` / `relay revoke-device`; relay-local (never synced
  or exported). See `docs/PAIRING.md`.
- Weighted remote crews: `serve --weight N` + live worker count in
  `/healthz`; `crew survey` fleet view; `crew dispatch` splits elastic crews
  across reachable primaries by weight (largest remainder) with per-relay
  `--relay-auth`. See `docs/CREWS.md`.

## 5.0.0 (2026-10-03)

BREAKING: fresh identities now default to the `worker` role — `spawn`,
`spawn-kill`, `channel post`, `result record`, `race close`, and role
grants need `lead` or `admin`. First registration on a board is `admin`;
pre-existing records map to `lead`, so established crews keep working.
Automations that register a new name and immediately spawn must now get a
grant first (`register --from <admin> --for <name> --role lead`), or set
`acl default-role` for the board. Everything else is additive.

- Scale/arch (§4.1): `test/load.mjs` synthetic load test (`bench:load`,
  10/100/1k/10k fan-outs, hardware line); `bench-poll` dir-scan
  measurement; `storage --json` + `docs/STORAGE.md` decision note;
  `pool --count/--pool-size` worker pool with backpressure + `pool-status`;
  sync HLC (`hlc`+`v`) merge with tombstones (`prune` writes, sync honors,
  `--dry-run` reports); `listen --watch` (fs.watch) + `GET /api/events`
  SSE; reply-index O(N) fix in gather/thread; `--max-turns` default 50.
- Coordination (§4.2): `channel create|post|tail|search|summarize|list`
  shared append-only log with per-reader cursors (synced union-by-id);
  group-scoped channels (`group channel`, `send --to-group --also-channel`,
  `gather` includes mirrors); reader-side digesting (`--digest`,
  `--grep`, `--priority`, `--max-chars`, `channel summarize`);
  `examples/consolidator.mjs` + `docs/CONSOLIDATOR.md`;
  `spawn --worktree|--branch`, `--oneshot|--persistent`;
  `lock acquire|release|list` advisory locks (off by default);
  `docs/DELIVERY.md` (at-least-once, ordering, death-mid-brief,
  unacked-timeout reassign, partitions, lifetimes); `inbox --older-than`.
- Group outcomes (§4.3): `ack --verify "<cmd>"` machine-verification hook
  (exit 0 acks + records output, `AGENTBOARD_MSG`/`AGENTBOARD_BOARD` env);
  `send --artifact`; `result record|show|list` verified-only group results;
  `race start|close [--kill]` first-verified-wins; `group status|telemetry`
  (running, replies, verified, spend); attribution reply→batch→groups.
  Docs: `docs/VERIFIER.md`, `docs/GROUPS.md`.
- Security (§4.4): salted-hash token storage (0600, legacy migrates,
  never synced) + `token rotate`; relay `--secret` auth + `--allow-remote-spawn`
  opt-in, `--allow-cmd`, `--workdir-root`, audit log; `--auto` loud
  confirmation (`--i-understand-danger`) + sandbox warning; untrusted-peer
  envelope + sender types + message HMAC (`inbox --verify`);
  hash-chained `log` + `log --verify`; `docs/THREAT_MODEL.md`,
  `docs/ISOLATION.md` (+ `spawn --isolate`); loop/cost guards — rate limit
  (`--no-rate-limit`), `fwd` cap 5, 10s dedupe, budgets
  (`--budget-tokens/--budget-minutes`), fan-out estimate (`--yes` past 100),
  `spawn --timeout`, `stop --all`; `docs/LIMITS.md`.
- Docs/hygiene/vendor (§4.5–4.8): `docs/EXPERIMENTS.md` ablation design, `docs/QUICKSTART.md`,
  `docs/TROUBLESHOOTING.md`, `docs/WHEN_NOT.md`, `docs/COMPATIBILITY.md`
  (6-adapter matrix), `SECURITY.md`, `CONTRIBUTING.md`, issue templates,
  `examples/t3-pairing.md` + `examples/hermes-pairing.md`; README reframed
  (mixed-harness lead audience, 10k = recipient limit, schema-v2 note);
  CI on Linux/macOS/Windows × Node 18/20/22 (`npm test`, embeds `--check`,
  bench regression) + status badge; `test/fault-injection.mjs` +
  `test/integration.mjs` wired into `npm test`.

- Enterprise Phase 1a — per-identity token lifecycle: `register
  --expires-in <dur>` (`expiresAt`, expired fails loudly); `revoked/`
  revocation list + `token revoke --from <caller> --target <name>` (syncs,
  never resurrected); `token rotate [--expires-in]` records `rotatedAt` +
  `token status [--json]` (no secrets); `register --service <name>`
  (vault-stored, hidden from `agents --active`); `register --offboard
  <name> --from <admin>` (revokes, sends refused, inbox kept).
  See `docs/IDENTITY.md`.
- Enterprise Phase 1b — RBAC + ACLs: roles {admin, lead, worker,
  auditor} (first registration is admin; legacy maps to lead);
  `authorize()` after every `checkToken()` (CLI + MCP + relay
  `/api/spawn` + `/api/kill`); auditor read-only; leads own-crew kills.
  Per-board `acl {defaultRole, frozen}` + `acl set/show`;
  restricted groups (`group restrict`) — `--to-group` needs
  admin/lead/member. See `docs/RBAC.md`.
- Enterprise Phase 1c — OIDC + TLS: `serve --tls-cert/--tls-key`
  (node:https, same routes), `sync`/`listen --with https://`,
  `--insecure` dev-only; `--mtls-ca` + `--mtls-cert/--mtls-key` for
  relay-to-relay; `login --issuer/--client-id/--token` (discovery+JWKS,
  iss/aud/exp, 60s skew) binding `oidc-<sub>`; `serve
  --oidc-issuer/--oidc-audience` Bearer alternative to `--secret`.
  See `docs/OIDC_TLS.md`.
- Enterprise Phase 2a — audit export + legal hold: v:1 signed envelopes
  (seq/prevHash/sig via `AGENTBOARD_AUDIT_KEY`, `log --verify` reports
  first-broken-seq); `serve --audit-forward <url>` off-box spool
  (at-least-once, schema in `docs/AUDIT_EXPORT.md`); `hold place|lift`
  (admin) / `hold status` — active hold refuses `prune`.
- Enterprise Phase 2b — backup + tenancy: `board export --out <file>`
  (AES-256-GCM, secrets stripped unless `--include-secrets`);
  `board import --in <file> --into <dir>` (GCM-verified, holds respected);
  `snapshot schedule|run|show` (cron-friendly, `--keep`);
  `quota set|show` (`quotas` + `tenant` in board.json, enforced on
  send/channel/register, shown in `storage --json`). Tenants are
  separate boards. See `docs/TENANCY.md`.
- Enterprise Phase 3 — HA + compliance docs: `serve --standby
  <primary>` read-replica (writes 503 + `X-Relay-Role`), `relay
  status|promote`, `--promote-on-miss` + `--fence` split-brain guard,
  `GET /healthz` for LBs. `docs/HA.md`,
  `docs/SHARED_RESPONSIBILITY.md`, `docs/CERT_READINESS.md`.
- Registration atomicity restored (enterprise follow-up): fresh claims
  (CLI `register`, first-`send` mint, `register --for` grant, MCP
  `dm_register`/`dm_send` mint) win via exclusive file create — parallel
  claimants fail loudly instead of last-writer-wins; mint-over-existing
  paths verify the write won (fault-injection concurrent-claims green).

## 4.1.0 (2026-09-26)

- Cursor adapter: `init --harness cursor` writes `.cursor/mcp.json` +
  `.cursor/hooks.json` (flat entries, Claude-compatible stop envelope),
  auto-detects `.cursor/`, validates in `doctor`; `spawn --harness cursor`
  runs headless `cursor-agent -p --force --trust` (`--auto` adds `--yolo`).

## 4.0.0 (2026-09-25)

BREAKING: agent and group names are lowercase-normalized — boards that
treated case variants (`Alice` vs `alice`) as distinct names merge them;
re-register once if affected.

- Incremental sync: `GET /sync/manifest?since=` + per-peer cursors in
  `sync-state/` (local only, 60s overlap, advanced on success only).
- Push: `GET /sync/wait` long-poll (token-checked, backlog-then-follow)
  + `listen --with` for relay-side waiting with no local board. One shared
  500ms ticker serves all waiters (single board scan per tick, routed in
  memory) instead of one scan per waiter.

- Remote crews: `POST /api/spawn` on `serve` relays boots crews on the
  relay machine (full CLI arg mirror, token-checked, per-worker results);
  `/api/kill` shared with the dashboard. Spawn always writes direct DMs
  now, even past the broadcast threshold (every worker keeps its own reply
  id) — fixes `--max-spawn` crews silently failing.
- Dashboard: groups + sync-peer tables, mobile table scrolling.

- Identity: agent and group names are lowercase-normalized (`Alice` and
  `alice` are one agent — same inbox, token, pid record). Boards that
  treated case variants as distinct names should re-register once.
  BREAKING for such boards.

- Spawn: `--count N [--prefix p]` auto-names elastic crews (`p-1..N`,
  merged with `--to`, same 20/call cap); names with a live worker are
  refused, stale names reusable.
- Scale ceilings: fan-out limit 1000 → 10000; `spawn --max-spawn N`
  overrides the 20/call default when you have the compute.

## 3.0.0 (2026-09-24)

BREAKING: first `send`/`register` as a new name mints its token; all
addressed reads/writes need `--token`/`AGENTBOARD_TOKEN` after that.
Re-register once per agent to claim pre-token names.

- Presence: every `inbox`/`listen`/`send` (plus hook polls and opencode
  pushes, throttled to 1/min) refreshes `lastSeen`; `agents --active
  [--window 300]` (CLI) and `dm_agents {active, window}` (MCP) list only
  live names. Reading your inbox auto-creates your agent record.
- Retention: new `prune [--older-than 7d] [--dry-run]` deletes old
  DMs/broadcasts, orphaned delivered markers, and stale spawn logs.
  Surviving markers are kept so cursors never replay.
- Spawn: new `spawn` command briefs N workers AND boots them detached
  (opencode/claude/codex/grok/antigravity first-class + generic `--cmd`),
  20/call cap, pid recorded, `--dry-run` previews the exact command.
- Ack/threading: new `ack (--id | --all)`, `inbox --unacked` (+ `acked`
  flags in `--json`), board-wide `thread --id`, `dm_ack` + `unacked` on the
  MCP server. `spawn status` reports done (reply waiting) vs done (reply
  acked). Prune also reaps orphaned ack markers.
- Identity: first `send`/`register` as a new name mints its token
  (`abt-…`, printed once); all addressed reads/writes need `--token` or
  `AGENTBOARD_TOKEN` after that. Kills `--from` spoofing over the CLI —
  not local file tampering (documented trust boundary). `dm_send`/
  `dm_inbox`/`dm_ack` take `token`; `dm-send` tool reads `AGENTBOARD_TOKEN`.
  `doctor` reports pre-token legacy records.
- Live view: `agentboard web [--port 0]` serves a localhost dashboard
  (workers with reply/ack/log tail, presence, broadcasts, recent activity;
  JSON at `/api/board`), polling every 5s. Reads are open; per-worker kill
  buttons POST token-checked `/api/kill` (shared core with `spawn-kill`,
  JSON-only). Tokens are never rendered.
- Kill switch: `spawn status` (liveness via kill-0 with pid-recycling
  caveat, reply arrival, ack state, log tail) and `spawn-kill --to/--all`
  (token-checked, whole-tree on Windows, confirms death). Closing the
  terminal never stops detached workers — this does.
- Groups + reduce: named recipient sets (`group create|add|remove|show|
  list|delete`, CLI-managed) addressed by `--to-group` (send/spawn),
  `to_group` (MCP, dm-send tool); `gather --batch` (`dm_gather` on MCP)
  reduces a batch to briefs + all replies, oldest first. Small fan-out
  echoes now always include the batch id (gather needs it).
- Scale: `index/broadcasts.json` manifest (lock-guarded writes, self-healing
  readers, prune compaction, never synced) + `npm run bench` budgets
  (500-fan-out, 300-broadcast inbox, gather, prune).
- Remote boards: `serve` (manifest/file/put endpoints, traversal-guarded)
  + `sync --with --interval --dry-run` (conflict-free union for immutable
  files, newer-mtime LWW with mtime propagation for presence/cursors/
  groups; index/logs/board.json stay local).

## 2.4.1 (published 2026-09-23)

- Opencode watcher is now at-least-once: a failed `promptAsync` push (e.g.
  into a stale session failing with `encrypted_content was not issued to
  this caller`) releases the `delivered/<agent>/<msg>.json` marker, leaves
  `cursors/<agent>.json` alone, and invalidates the stale
  `agents/<agent>.json` sessionId so mail waits for pull until the live
  session re-registers. The cursor advances only on success, so failed
  pushes are retried instead of black-holed.
- New `redeliver --from <you> (--id <msg-id> | --all)` recovers mail a dead
  watcher already consumed: clears delivered markers and rewinds the cursor
  so the next poll/push treats the message as fresh (the DM itself is never
  touched — `inbox` always shows full history).

## 2.4.0 (published 2026-09-21)

- Broadcast send: `--to alice,bob,carol` (CLI) / comma-list `to`
  (`dm-send` tool, `dm_send` MCP) fans one brief out to up to 20 agents —
  one DM each, unique id, shared `batch` id. The DM *is* the task: documented
  fan-out pattern (brief + scope + done-criteria, owners decide, summaries
  back) in README, AGENTS.md block, and AGENTS.template.md.
- Threading + staleness metadata: `--subject` / `--reply` (CLI flags,
  `dm-send`/`dm_send` args) stored on every message and shown by
  inbox/listen/hook/plugin; every send stamps the sender's git rev
  (best-effort, omitted outside checkouts) so recipients spot stale
  file:line numbers. Push footers nudge re-reading cited files vs rev.
- Split-board visibility: `send`/`inbox`/`agents`/`register` echo
  `[board <path>]` everywhere; empty inboxes name their board; drive-root
  refusals quote the cwd and the walk-up bases tried (opencode tool tries
  worktree, directory, then cwd). `doctor` prints board + AGENTBOARD_DIR
  state + cwd + git rev.
- Read commands never plant boards: `agents`/`inbox`/`listen` (CLI) and
  `dm_inbox`/`dm_agents` (MCP) fail loudly with the resolved path when no
  `board.json` is there, instead of showing an empty room.
- Parallel-send hardening: unique message ids (4 random bytes), pid-tagged
  atomic tmp+rename with one Windows AV-hold retry, verified with 6
  concurrent senders.
- `sync-embeds.mjs` keeps the global-install embeds in `bin/agentboard.js`
  byte-identical to `opencode/tools/dm-send.js` + `opencode/plugins/dm-watch.js`.

## 2.3.0 (unpublished)

- Board resolution walks up to the project board (CLI, hook helper, MCP
  server, opencode tool + plugin), so agents running from subdirectories or
  detached worktrees stop planting stray boards.
- Every send echoes its board (`[board <path>]`); optional `board` param on
  `dm-send` and all MCP tools for an explicit anchor.
- Writers refuse to auto-create a board at a drive root and fail loudly
  (set `AGENTBOARD_DIR` / pass `board` instead).
- Troubleshooting section: split-board recovery, `doctor` flow.

## 2.2.0

- Hook delivery is now batched (max 5 per poll): the cursor stops at the last
  fully printed message, the rest follows on later polls. No more silently
  truncated mail.
- Unified delivery tracking: `agentboard-hook` and the opencode watcher
  plugin share `delivered/<agent>/<msg>.json` markers plus the
  `cursors/<agent>.json` pointer, so mixed-harness agents never get doubles.
- New `agentboard doctor` command validates board + per-harness wiring
  (exit 1 with FAIL lines when broken).
- New `poll --idle-after <sec>` gate; Antigravity PreInvocation wiring uses
  30s so per-call hooks stay quiet when mail just arrived.
- `init --portable` writes PATH-based MCP entries (`agentboard-mcp`) for
  global installs; `files` allowlist added for npm publishing.
- Trust boundary documented (board is unauthenticated by design).

## 2.1.0

- Multi-harness layer: one zero-dependency stdio MCP server
  (`bin/agentboard-mcp.js`, tools `dm_send`/`dm_inbox`/`dm_agents`/
  `dm_register`) serving Claude Code, Codex, Antigravity, grok-build,
  opencode.
- `bin/agentboard-hook.js`: SessionStart/Stop helper with per-harness
  envelopes (decision/block for Claude/Codex/grok, continue/injectSteps
  for Antigravity).
- `init --harness <list>` with marker auto-detect
  (`.opencode` `.claude` `.codex` `.agents` `.grok`), board.json record,
  merge-safe JSON wiring, per-harness AGENTS.md notes.

## 2.0.0

- Destructive strip-down to DM-only: `init register agents send inbox
  listen`. Removed tasks, claims, holds, verify gates, cooldowns.
- opencode push layer: `dm-send` tool + `dm-watch` plugin
  (`client.session.promptAsync` injection, fire-once markers).

## 1.1.0

- Legacy task-board model (tasks, claims, leases, holds, stats).
