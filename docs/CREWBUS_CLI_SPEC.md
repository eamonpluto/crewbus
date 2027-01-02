# Crewbus Unified Interactive CLI / REPL Spec

> **Status:** Design spec (grounded in `crewbus` v13.0.0).  
> **Baseline:** Zero-dependency Node.js `>=18` ESM (`bin/crewbus.js`, `bin/lib/store.js`, `bin/lib/freehand.js`, `bin/lib/freehand-helpers.js`, `bin/lib/spawn.js`).  
> **Principle:** *One CLI, one set of flags — start solo with Freehand, escalate to a full crew without switching tools.*

---

## 1. Why Unified Beats a Separate Freehand CLI

Today `crewbus` is script- and board-first: trying the native Freehand harness requires `crewbus init` → `crewbus spawn --harness freehand` → `crewbus meter`. That adds friction for solo dogfooding and first-time users.

Splitting Freehand into its own binary would fork flags, docs, and mental models. Instead, adding a **thin, line-oriented interactive REPL** directly inside `bin/crewbus.js` (reusing `runFreehandLoop` verbatim from [`bin/lib/freehand.js`](../bin/lib/freehand.js)) gives `crewbus`:

- **Zero-ceremony solo mode:** Run `crewbus` (or `crewbus repl` / `crewbus chat`) in any repo and talk to an API model immediately using the existing Freehand loop (`pure`, `assist`, or `guided`).
- **Progressive disclosure to multi-agent crews:** Escalate from the same prompt using `/spawn`, `/board`, `/inbox`, and `/meter` without leaving the session.
- **Zero new dependencies:** Uses only Node built-ins (`node:readline`, `node:fs`, `node:path`, `node:os`, `node:crypto`, `node:child_process`).
- **Full backwards compatibility:** Every existing subcommand in `main()` ([`bin/crewbus.js`](../bin/crewbus.js)) keeps its exact behavior and exit codes.

---

## 2. Entry Points & TTY Behavior

Grounded in `main()` at the bottom of [`bin/crewbus.js`](../bin/crewbus.js):

| Invocation | Condition | Behavior |
| :--- | :--- | :--- |
| `crewbus` (no args) | `process.stdin.isTTY && process.stdout.isTTY` | Launch interactive REPL (wait for first prompt). |
| `crewbus` (no args) | Non-TTY (pipes, CI, scripts) | Print `USAGE` and return (unchanged). |
| `crewbus repl [flags]` / `crewbus chat [flags]` | Any | Launch interactive REPL explicitly (accepts optional `--prompt` / `--prompt-file` initial message). |
| `crewbus <existing-cmd> ...` | Any | Existing `switch (cmd)` dispatch in `main()`, completely untouched. |
| `crewbus --help` / `-h` / `help` | Any | Print `USAGE` (updated with a short `repl` / `chat` line). |

---

## 3. Session & Board Resolution (No Scattered `.crewbus/` Dirs)

Running `crewbus` interactively inside a random repository must **not** silently create a board directory on disk.

> **Grounding note:** `bin/crewbus.js` imports its real board helpers from [`bin/lib/store.js`](../bin/lib/store.js): `findBoardUpward(start)` (lines 55–65), `boardDir(args)` (line 39), and `requireBoard(args)`. There is no `resolveBoard()` function in `bin/crewbus.js`.

1. **Board already exists** (`findBoardUpward(cwd)` returns a path, or `--board <dir>` / `--global` is explicitly passed):
   - Attach to that board.
   - Store the interactive lane's Freehand session under `<board>/worker-sessions/<agent>/` (default agent name `lead` or `--from <name>`).
   - `/board`, `/inbox`, `/meter`, and `/spawn` operate directly on that board.
2. **No board exists:**
   - Run an **ephemeral local session** under:
     1. `--session <dir>` if passed, else
     2. `process.env.FREEHAND_SESSION` if set, else
     3. `~/.crewbus/repl/<sha256-12(path.resolve(cwd))>/` if `--resume` is passed, else
     4. `<os.tmpdir()>/crewbus-repl-<sha256-12(path.resolve(cwd))>/`.
   - Create `sessionDir` with mode `0o700` where supported.
   - Do **not** call `init` until the user explicitly runs `/spawn` (which lazily initializes the board in `cwd` and switches subsequent board commands to it).

---

## 4. Required Pre-Work & Minimal Changes to Existing Code

### 4.1 Register Freehand Flags in `VALUE_FLAGS` ([`bin/lib/store.js`](../bin/lib/store.js#L226-L234))
`--provider`, `--api-base`, `--api-key-env`, `--freehand-mode`, `--context-window`, `--leg-threshold`, `--verify-cmd`, `--max-verify-retries`, `--max-output-tokens`, `--prompt`, and `--prompt-file` are currently missing from `VALUE_FLAGS`. Add them so `restArgs(args)` never misclassifies flag values as positional arguments in `repl`, `chat`, or `spawn`.

### 4.2 Fix `Meter` Resume Persistence ([`bin/lib/freehand.js#L409-L425`](../bin/lib/freehand.js#L409-L425), `#L694`)
Today `runFreehandLoop` always constructs a fresh `new Meter(sessionDir, Date.now(), { contextWindow })`, resetting `turn = 0`, `leg = 1`, `inputTokens = 0`, `cachedTokens = 0`, `outputTokens = 0`, `costUsd = 0`, `failStreak = 0`, and `verifyAttempts = 0` even when `resume: true`.

- Add `Meter.load()` (or pass `{ resume }` to the constructor): when `resume && fs.existsSync(this.meterPath)`, restore accumulated counters (`turn`, `contextTokens`, `inputTokens`, `cachedTokens`, `outputTokens`, `costUsd`, `leg`, `failStreak`, `verifyAttempts`, `startedAtMs`) while letting the caller override `contextWindow`.
- Keep `this.leg` starting at **`1`** (existing convention at line 421: first archived leg is `leg-1.json`, next leg is `leg-2`).
- Note: `verifyAttempts` resets at the start of a new user turn in the REPL so a prior failed verification does not permanently exhaust retries on the next prompt.

### 4.3 Additive Hooks in `runFreehandLoop` ([`bin/lib/freehand.js#L665-L883`](../bin/lib/freehand.js#L665-L883))
All optional, zero overhead for headless `spawn`:

1. **`onEvent` callback** (default `null`):
   - `{ type: "tool_start", name, command, input }` — before running `bash` or a guided tool.
   - `{ type: "tool_end", name, exitCode, durationMs }` — after each tool call completes.
   - `{ type: "assistant", text }` — extracted via a tiny `extractAssistantText(provider, assistantMessage)` helper (Anthropic `content` block array of `{ type: "text", text }` vs OpenAI string `content`).
   - `{ type: "verify", attempt, maxRetries, exitCode }` — when `--verify-cmd` runs.
   - `{ type: "leg_rollover", fromLeg, toLeg, archivePath }` — when `archiveRelayLeg()` fires.
   - `{ type: "note", text }` — when a one-shot recovery hint, malformed/unknown tool bounce-back, or transcript reload note is emitted.
2. **Return `assistantText`** on the result object alongside `{ exitReason, meter, footer, transcriptPath }`.
3. **Optional `signal` (`AbortSignal`)**: threaded into `fetch` in `callProvider()` and used to kill the active bash process group via `killProcessGroup(pid)` so `Ctrl+C` cleanly aborts an in-flight turn without exiting the REPL.

No existing callers or tests break because all three additions are optional.

### 4.4 Shared Flag Validation Helper
Extract `parseFreehandFlags(args, { allowLists = false })` from `cmdSpawn` ([`bin/crewbus.js#L3503-L3527`](../bin/crewbus.js#L3503-L3527)) so `cmdSpawn` (which accepts comma-cycled `--freehand-mode` and `--context-window` lists) and `repl` (which requires single scalar values) share one validation implementation and cannot drift.

### 4.5 Never Call `fail()`-Bearing Subcommands In-Process
`fail()` in [`bin/lib/store.js#L34-L37`](../bin/lib/store.js#L34-L37) calls `process.exit(code)`. Invoking `cmdInit`, `cmdSpawn`, `cmdInbox`, or `cmdBoard` directly inside the REPL would kill the interactive session on any invalid flag or error.

Instead, slash commands that delegate to existing crewbus commands (`/spawn`, `/board`, `/inbox`) run the CLI in a child process via `spawnSync(process.execPath, [crewbusEntry, ...argv], { cwd, stdio: "inherit" })`. This is:
- Zero refactor of existing `cmd*` handlers
- Crash-isolated from `process.exit()`
- 100% faithful to existing CLI output and permissions

---

## 5. New Module: `bin/lib/repl.js`

A single zero-dependency module imported lazily by `bin/crewbus.js` only when entering `repl` / `chat` (or bare TTY `crewbus`), so startup time for normal CLI subcommands stays unchanged.

### 5.1 Bus-First Startup Detection (Never Gate on an API Key)
`crewbus>` **always opens immediately** — subscription users with third-party CLI harnesses never need an API key. On startup, the REPL detects what is available without prompting:

1. **Board:** attached board path (`findBoardUpward(cwd)` / `--board` / `--global`), or `solo (ephemeral)`.
2. **Installed outer harnesses:** reuse `detectHarnessBinaries()` from [`bin/lib/launch.js`](../bin/lib/launch.js).
3. **API keys in environment:** check `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` (or `--api-key-env <VAR>` if passed).
   - If `--provider` is omitted and `--api-base` is unset: if `ANTHROPIC_API_KEY` is set and `OPENAI_API_KEY` is not, default Freehand to `anthropic`; otherwise `openai`.

Plain text input (`crewbus> fix auth bug`) follows three smooth paths:

| What the user has | Plain text behavior |
| :--- | :--- |
| **API key set** (with or without CLI harnesses) | Runs directly through Freehand (`pure` / `assist` / `guided`), or routes to the `/use <harness>` target if changed. |
| **No API key, has CLI harnesses** (`claude`, `codex`, `opencode`, …) | Never fails on missing key — dispatches as a brief to the active `/use` harness (or asks the user to pick one / run `/spawn <harness> <task>`). |
| **Neither yet** | Prints a 2-line nudge: run `/key` to enable Freehand, or install a supported CLI harness (`claude`, `codex`, `opencode`). `/help` and `/doctor` still work. |

### 5.2 Flag Surface (Exact Parity with `cmdSpawn`)

| Flag | Default | Notes |
| :--- | :--- | :--- |
| `--provider <name>` | auto / `openai` | `anthropic` or `openai` (or OpenAI-compatible) |
| `--api-base <url>` | provider default | Custom OpenAI-compatible endpoint (requires explicit `--api-key-env`) |
| `--api-key-env <VAR>` | provider default | Env var forwarded to the API only (scrubbed from `bash`) |
| `--model <id>` | provider default | Model identifier |
| `--freehand-mode <mode>` | `pure` | `pure` \| `assist` \| `guided` (single value in REPL) |
| `--context-window <n>` | unset | Enables `ctx X/Y (%)`, proportional spill, relay legs |
| `--leg-threshold <r>` | `0.85` | `0.5..0.95` |
| `--no-leg-reset` | off | Disables automatic relay-leg rollover |
| `--verify-cmd "<cmd>"` | unset | Host-side stop gate (`assist`/`guided`) |
| `--max-verify-retries <n>` | `2` | Retries before `exitReason: "verify_failed"` |
| `--max-output-tokens <n>` | `8192` | Output token cap |
| `--max-turns <n>` | `50` | Max turns per user message |
| `--from <name>` | `lead` | Agent name when attached to a board |
| `--board <dir>` / `--global` | auto (`findBoardUpward`) | Explicit board attachment |
| `--session <dir>` | auto | Override `FREEHAND_SESSION` directory |
| `--resume` | off | Resume existing `transcript.json` + `meter.json` |
| `--prompt "<text>"` / `--prompt-file <p>` | unset | Run an initial prompt before entering the `>` loop |

### 5.3 Built-in Slash Commands
Parsed before sending a line to `runFreehandLoop` or the active harness:

| Command | Action |
| :--- | :--- |
| `/help` | List slash commands and active config (`use`, `provider`, `model`, `mode`, `board`/`session`). |
| `/use <harness>` | Set the default target for plain messages (`freehand`, `claude`, `codex`, `opencode`, etc.). |
| `/key` | Masked prompt to enter an API key for Freehand (`anthropic` / `openai`). Stored in parent process memory only (scrubbed from `bash` subprocesses via `buildSafeBashEnv`), with opt-in save to `~/.crewbus/env` (`0o600`). |
| `/mode <pure\|assist\|guided>` | Switch `freehandMode` for subsequent turns in the same session. |
| `/model <id>` | Switch `model` for subsequent turns. |
| `/meter` | Print live `Meter.formatFooter()` line and summary (`turns`, `leg`, `exitReason`, `failStreak`). |
| `/spawn <harness> <task...>` | Lazily run `crewbus init` (via `spawnSync`) if no board is attached, then run `crewbus spawn --harness <harness> --body <task>`. |
| `/board` | Run `crewbus board` (via `spawnSync`) if attached, else print that the session is solo/ephemeral. |
| `/inbox` | Run `crewbus inbox --from <agent>` (via `spawnSync`) if attached. |
| `/doctor` | Run `crewbus doctor` (via `spawnSync`). |
| `/verify [cmd]` | Set `--verify-cmd` to `cmd`, or clear it when called with no argument. |
| `/reset` | Archive existing `transcript.json` (if non-empty) to `log/legs/reset-<stamp>.json`, remove active `transcript.json` and `meter.json`, and start fresh. |
| `/exit` / `/quit` | Exit cleanly (`Ctrl+D` also exits cleanly). |

### 5.4 Terminal Output & Signal Handling (No Heavy TUI)
Plain line-oriented stdout via `node:readline`:
- **Startup banner (2 lines):** version, board/`solo`, ready CLI harnesses + API key status, and a one-line hint (`/help`, `/spawn`, `/key`).
- **During a turn:**
  - Tool trace: `$ <cmd> -> exit <code> (<ms>ms)` (or `read_file <file> -> ok` in `guided` mode).
  - Relay rollover: `[leg] archived leg-1.json -> starting leg-2`.
  - Verify gate: `[verify] attempt 1/2 -> exit <code>`.
- **After a turn:** model's `assistantText` followed by `res.footer`.
- **Prompt:** `crewbus> ` (or `crewbus[assist]> ` / `crewbus[guided]> ` when in Freehand non-`pure`, or `crewbus[claude]> ` when `/use` points at an outer harness).
- **`Ctrl+C`:** aborts an in-flight turn via `AbortController` without crashing the REPL; when idle, clears the current input line (second `Ctrl+C` exits cleanly).

---

## 6. Implementation Map

1. **Phase 0 — Groundwork fixes:**
   - Add Freehand flags to `VALUE_FLAGS` in [`bin/lib/store.js`](../bin/lib/store.js).
   - Add `Meter.load()` (preserving `leg` starting at `1`) + optional `onEvent`, `assistantText`, `extractAssistantText()`, and `signal` in [`bin/lib/freehand.js`](../bin/lib/freehand.js).
   - Extract `parseFreehandFlags(args, { allowLists })` shared by `cmdSpawn` and `repl`.
2. **Phase 1 — `bin/lib/repl.js`:**
   - Implement `runRepl({ cwd, args, crewbusEntry, findBoardUpward, boardDir })` with `node:readline`, ephemeral/board session resolution, provider auto-detection, slash commands (delegating board commands via `spawnSync`), `/reset` archiving, and `AbortController` `SIGINT` handling.
3. **Phase 2 — Wire into `bin/crewbus.js`:**
   - Add `case "repl":` and `case "chat":` in `main()`.
   - For `case undefined:`, launch `runRepl` only when `process.stdin.isTTY && process.stdout.isTTY`; otherwise print `USAGE`.
   - Update `USAGE` with a brief `repl` / `chat` line.
4. **Phase 3 — Tests & Docs:**
   - Add `test/crewbus.repl.mjs` covering: `Meter` resume persistence, `onEvent` emission, `extractAssistantText` (Anthropic + OpenAI), `VALUE_FLAGS` handling, slash command parsing (`/mode`, `/model`, `/verify`, `/reset`, `/meter`, `/exit`), non-TTY fallback to `USAGE`, ephemeral session dir creation without creating `.crewbus/`, provider auto-detection, and `AbortSignal` cancellation.
   - Add a short section to `documentation.html` and `README.md`.

---

## 7. Non-Goals

- **No full-screen TUI:** No raw-mode cursor gymnastics, split panes, syntax-highlighted diff viewers, or mouse capture.
- **No npm dependencies:** Pure Node.js `>=18` built-ins only.
- **No separate `freehand` binary:** Freehand stays a first-class mode inside `crewbus`.
- **No silent `.crewbus/` pollution:** Ephemeral solo sessions stay out of the working tree until the user initializes a board or runs `/spawn`.
