# Crewbus Freehand — Small-Model Support Spec (`--freehand-mode`)

> **Status:** Design spec (opt-in extension to implemented `bin/lib/freehand.js`).  
> **Baseline:** `crewbus` v13.0.0 (zero-dependency Node.js `>=18` ESM).  
> **Principle:** *Scaffolds belong in the environment, not in the cage.*

---

## 1. Why the Conventional Approach Misses the Point

The standard recipe for accommodating weaker models — adding `read_file`, `edit_file`, `grep` JSON schemas, a static workflow checklist, and silent LLM auto-compaction — simply rebuilds OpenCode/Claude Code inside `bin/lib/freehand.js`.

It solves the right failure modes with the wrong mechanism:

- **Bloating the static prefix on every turn** charges every request for tool schemas even when the model doesn't need them, and pulls small models into rigid single-step call loops instead of Unix composition.
- **Static workflow prompts & recurring reminders** become background noise that weaker models skim past — the exact failure documented in both Freehand (`arXiv:2612.02442v2`) and Swarm Scaling Laws.
- **LLM auto-summarization with a weak model** is the worst possible pairing: asking a small model to summarize 80 turns of its own debugging drops exact file paths, error lines, and constraints, then poisons the rest of the run.

Instead, Crewbus can support small/lower-tier API models **without betraying Freehand's 3-primitive loop** by putting the crutch **in the environment, on demand, and outside the core prompt/schema prefix**.

---

## 2. Graduated Capability Dial (One Flag)

| Mode | Default? | Target | Static Prefix | Mechanism |
| :--- | :--- | :--- | :--- | :--- |
| **`pure`** | **Yes** | Frontier models | `~0.35K` tokens (`bash` only) | Unchanged v13.0.0 Freehand loop (plus §3 bugfixes that benefit all tiers). |
| **`assist`** | Opt-in | Mid/small API models & local coding models | `~0.35K` tokens (`bash` only) | **Zero-schema crutches:** `$PATH` helper scripts (`cb-read`, `cb-patch`, `cb-find`, `cb-ctx`), window-proportional output spill, fact-only meter telemetry, one-shot event-triggered recovery hints, and **disposable relay legs** instead of auto-compaction. |
| **`guided`** | Opt-in | Weakest/tiny models whose tool-calling collapses without structured schemas | Higher (opt-in) | Everything in `assist`, plus optional structured `read_file` / `edit_file` / `search` tool schemas and an optional host-side `--verify-cmd` stop gate. |

All modes keep `pure` as the untouched default. Zero npm dependencies.

---

## 3. Baseline Bugfixes in `bin/lib/freehand.js` (Apply to All Modes)

Reading the current `bin/lib/freehand.js` exposes three silent-failure bugs that hurt *every* model — and hit small models hardest:

1. **Malformed tool JSON swallowed silently** ([`freehand.js#L398`](../bin/lib/freehand.js#L398)):
   - Currently: `try { input = JSON.parse(tc.function.arguments || "{}"); } catch {}` runs `bash` with `command: ""`.
   - Fix: Return a crisp error tool result (`[harness] invalid JSON arguments for bash: <err>. Pass {"command": "..."}.`) so the model sees and fixes its own syntax error instead of looping on an empty command.
2. **Unknown/hallucinated tool calls dropped silently** ([`freehand.js#L395`](../bin/lib/freehand.js#L395), [`#L346`](../bin/lib/freehand.js#L346)):
   - Currently: `.filter(... name === "bash")` silently discards hallucinated calls (e.g., `read_file`, `edit_file`, `grep` from post-training habits).
   - Fix: Return an error tool result for each unknown tool call (`[harness] unknown tool "<name>". Only bash(command, timeout_s?) is registered.`) — and in `assist` mode, append a single pointer to `cb-read` / `cb-patch` / `cb-find` on `$PATH`.
3. **Hardcoded Anthropic `max_tokens: 4096` & silent default models** ([`freehand.js#L330`](../bin/lib/freehand.js#L330), [`#L450`](../bin/lib/freehand.js#L450)):
   - Make `max_tokens` configurable via `--max-output-tokens` (default `8192` or model-safe value) rather than silently truncating long patches at `4096`.
4. **Respawn persistence gap in `launchSnapshotSpec()`** ([`spawn.js#L1558-L1576`](../bin/lib/spawn.js#L1558-L1576)):
   - Currently `provider`, `apiBase`, and `apiKeyEnv` are forwarded to `buildSpawnTarget()` / `buildRespawnTarget()`, but **not** persisted into `launchSpec` on `worker-sessions/<agent>.json`.
   - Fix: Persist `provider`, `apiBase`, `apiKeyEnv`, `freehandMode`, `contextWindow`, `verifyCmd`, and `maxOutputTokens` in `launchSnapshotSpec()` so `respawn` preserves the exact runner configuration.

---

## 4. `assist` Mode — The Four Unconventional Mechanisms

### 4.1 A2 (Execution): `$PATH` Helper Shims, Not Tool-Schema Bloat

Instead of injecting JSON schemas for `read_file`, `edit_file`, and `search` into every API request, `assist` mode writes **four tiny zero-dependency Node scripts** into `$FREEHAND_SESSION/bin/` and prepends that directory to `PATH` inside `buildSafeBashEnv()`:

| Helper | Usage | Why It Beats a JSON Tool Schema |
| :--- | :--- | :--- |
| **`cb-read`** | `cb-read <file> [start] [end]` | Line-numbered bounded slices; warns when output would be huge; pipes cleanly with `head`/`grep`. |
| **`cb-patch`** | `cb-patch <file> --old-file <p> --new-file <q>` or heredoc `--sep <tok>` | Exact-match replace **without bash quote-escaping hell**. On mismatch: exits non-zero with the nearest matching line range and whitespace/indent diff hint. Rejects ambiguous multi-matches unless `--all` is passed. |
| **`cb-find`** | `cb-find <pattern> [dir] [--glob <g>]` | Respects `.gitignore`-like skips (`node_modules`, `.git`), returns bounded `file:line:text` hits, works identically across Linux/macOS/Windows. |
| **`cb-ctx`** | `cb-ctx stats` · `cb-ctx prune <turn-range>` · `cb-ctx shrink-outputs <max-chars>` | **Invariant-safe `transcript.json` editor.** Lets small models curate memory without breaking provider `tool_use` / `tool_result` pairing (the #1 cause of HTTP 400 crashes when small models hand-edit JSON). |

The `assist` system prompt adds **only ~35 words** naming those four commands on `$PATH`. Total static prefix stays well under `~0.5K` tokens.

*Why this stays faithful to Freehand:* The model still acts through one `bash` primitive, still composes commands freely, and gradually stops needing the shims as models improve — **zero cage left behind**.

### 4.2 A1 (Strategy): Fact-Only Telemetry + One-Shot Event-Triggered Hints

Never inject a static checklist or recurring `<system-reminder>` stream.

1. **Extended one-line meter footer** (always factual, zero prescriptions):
   ```text
   [harness] turn 12 | ctx 41200/64000 (64%) | total in 182k (cached 94k) out 9k | $0.0812 | 4.2 min | fail-streak 2 | dirty 3
   ```
   - `ctx X/Y (Z%)` appears when `--context-window <tokens>` is set (otherwise `ctx X`).
   - `fail-streak N` counts consecutive non-zero exits (or identical normalized command hashes).
   - `dirty N` is optional fast count from `git status --porcelain` (cached/skipped if not a git repo or >200ms).

2. **One-shot, edge-triggered recovery hints** (emitted *once* on transition, silenced immediately once progress resumes — zero cost when a run goes smoothly):

| Trigger (Objective Signal) | One-Shot Note Appended to Tool Result |
| :--- | :--- |
| Same normalized command fails **3× in a row** | `[harness] note: identical command failed 3x. Inspect state or try a different approach (or checkpoint & escalate if blocked).` |
| **2 consecutive** malformed tool calls | `[harness] note: 2 malformed calls in a row. For multi-line edits, write temp files or use cb-patch.` |
| Context crosses **75%** of `--context-window` | `[harness] note: context at 75% (48k/64k). You can run cb-ctx shrink-outputs 1500 / cb-ctx prune, or let leg rollover start a clean window at 85%.` |
| Same file fails `cb-patch` **2× in a row** | `[harness] note: cb-patch missed twice on <file>. Re-read lines with cb-read before retrying.` |

### 4.3 A3 (Working Memory): Window-Proportional Spill + Disposable Relay Legs (No Lossy Summarization)

1. **Window-proportional output spill:**
   - Current fixed `OUTPUT_SPILL_LIMIT = 40_000` chars (~10K tokens) can blow a 32K–64K model in 2 commands.
   - In `assist`/`guided`, compute default spill cap when `--context-window` is set:
     ```js
     const spillLimit = Math.max(4_000, Math.min(40_000, Math.floor(contextWindow * 0.15 * 4)));
     ```
   - Full raw output still spills to `$FREEHAND_SESSION/log/outputs/<call-id>.log` so nothing is ever lost.

2. **Disposable Relay Legs (replaces blind LLM auto-compaction):**
   - Trigger: `contextTokens >= legThreshold * contextWindow` (default `legThreshold = 0.85`, opt-out via `--no-leg-reset`).
   - Instead of asking a weak model to summarize its entire chat history:
     1. Archive the full active `transcript.json` verbatim to `$FREEHAND_SESSION/log/legs/leg-<N>.json` (lossless, greppable on disk).
     2. Collect **deterministic ground-truth state** (no LLM call):
        - Original task brief path (or verbatim brief).
        - `git status --short` + `git diff --stat` (when in a git repo).
        - Latest `crewbus` checkpoint body on the board (if present).
        - Paths to `log/legs/leg-<N>.json` and `log/outputs/`.
     3. Give the model **1 final handoff turn** (optional, capped at 30s/1024 tokens) requesting a plain structured 5-field card: `done / remaining / files_touched / failing_checks / next_step`. If it fails or returns garbage, skip it and rely purely on the deterministic snapshot.
     4. Start **Leg `N+1`** with a **fresh, clean `transcript.json`** seeded with: original brief + deterministic snapshot + handoff card (if valid).
     5. Emit a checkpoint to the Crewbus board (`--checkpoint`) when running on a board so `worker-auto` and peers see the leg rollover in real time.

*Why this beats auto-compaction:* Exact diffs, real file paths, and verbatim raw legs stay intact on disk. Context drops from ~85% straight back to ~10% with **zero hallucinated summary drift**.

### 4.4 Crewbus-Native Twist: Deterministic Stop Gate (`--verify-cmd`)

Small models frequently emit a confident final answer ("All done!") without running verification.

- Opt-in `--verify-cmd "<shell cmd>"` (available in both `assist` and `guided`, default off):
  - When the model returns **no tool call** (attempting to exit), the runner executes `verifyCmd` directly on the host (via `runBashTool`, scrubbed env, bounded timeout).
  - Exit `0` → clean session exit (`exitReason: "completed"`).
  - Non-zero → record failure, append `[harness] exit held: verify command failed (exit <code>, attempt k/M):\n<middle-truncated tail>` as a user message, and continue the loop.
  - After `--max-verify-retries` (default `2`), exit with `exitReason: "verify_failed"` and surface the failure in `meter.json` so Crewbus/peers see an honest failure instead of a false pass.
- No LLM critic, no extra prompt bloat — just a deterministic host boundary (pure Freehand philosophy: *boundaries live in the environment*).

---

## 5. `guided` Mode — Optional Escape Hatch for Weakest Models

Reserved strictly for very small local/API models that cannot reliably emit shell commands even with `$PATH` shims.

- Adds **3 compact structured tool schemas** (`read_file`, `edit_file`, `search`) implemented directly in `bin/lib/freehand.js` by reusing the exact same underlying functions as `cb-read`, `cb-patch`, and `cb-find` (**single implementation, two frontends**).
- Strictly validates tool arguments before execution; returns actionable schema errors on bad types/missing fields.
- Retains `assist`'s `cb-ctx`, window-proportional spill, fact-only footer, one-shot recovery hints, relay legs, and optional `--verify-cmd`.
- Documented clearly as a **legacy crutch** to turn off once you upgrade the model.

---

## 6. CLI & Flag Surface

New optional flags on `crewbus spawn` (passed through to `bin/lib/freehand.js` and persisted in `launchSpec`):

| Flag | Values / Default | Scope |
| :--- | :--- | :--- |
| `--freehand-mode <mode>` | `pure` (default) \| `assist` \| `guided` | `freehand` only |
| `--context-window <tokens>` | positive integer (optional) | Enables `ctx X/Y (%)`, proportional output spill, and leg rollover trigger |
| `--leg-threshold <ratio>` | `0.5..0.95` (default `0.85`) | `assist` / `guided` (with `--context-window`) |
| `--no-leg-reset` | boolean | Disables automatic relay-leg rollover |
| `--verify-cmd "<cmd>"` | shell command (optional) | `assist` / `guided` (host-side stop gate) |
| `--max-verify-retries <n>` | integer >= 0 (default `2`) | With `--verify-cmd` |
| `--max-output-tokens <n>` | positive integer (optional) | Overrides hardcoded `4096` for Anthropic / sets `max_tokens` |

Example mixed-tier Crewbus spawn (frontier peer + assisted small model on the same board):
```sh
crewbus spawn "Refactor parser and add unit tests" \
  --harness freehand,freehand \
  --model claude-opus-4-5,qwen2.5-coder-32b \
  --freehand-mode pure,assist \
  --context-window 200000,32768 \
  --verify-cmd "npm test"
```
*(Per-worker comma-cycling for `--freehand-mode` and `--context-window` follows the existing `--model` / `--reasoning` convention in `cmdSpawn`.)*

---

## 7. Implementation Map (Phased)

1. **Phase 0 — Baseline fixes (all modes):**
   - Return error tool results on malformed JSON args & unknown tool names in `bin/lib/freehand.js`.
   - Add `--max-output-tokens`.
   - Persist `provider`, `apiBase`, `apiKeyEnv`, and new Freehand options in `launchSnapshotSpec()` (`bin/lib/spawn.js`).
2. **Phase 1 — Zero-schema `assist` core:**
   - New helper module `bin/lib/freehand-helpers.js` implementing `read`, `patch`, `find`, and `ctx` (invariant-safe `transcript.json` pruning/shrinking), emitted as executable shims into `$FREEHAND_SESSION/bin/` (and directly callable in-process by `guided` tools).
   - Window-proportional `OUTPUT_SPILL_LIMIT`.
   - Extended fact-only `Meter.formatFooter()` (`ctx X/Y (%)`, `fail-streak`, `dirty`) + edge-triggered one-shot recovery hints tracker.
3. **Phase 2 — Disposable Relay Legs & Stop Gate:**
   - Archive to `$FREEHAND_SESSION/log/legs/leg-<N>.json`, deterministic state snapshot, optional 5-field handoff card, clean Leg `N+1` boot, board checkpoint note.
   - Host-side `--verify-cmd` stop gate with `--max-verify-retries`.
   - Persist leg count, `exitReason`, `verifyAttempts`, and `failStreak` in `meter.json` (surfaced by `crewbus meter`).
4. **Phase 3 — Optional `guided` Tool Schemas & Mixed-Tier Cycling:**
   - Expose `read_file`, `edit_file`, `search` JSON schemas backed by `freehand-helpers.js` only when `--freehand-mode guided`.
   - Comma-cycled `--freehand-mode` and `--context-window` in `bin/crewbus.js` (`cmdSpawn`).
   - Tests in `test/crewbus.freehand.mjs` covering: malformed JSON bounce-back, unknown tool bounce-back, `cb-patch` fuzzy miss hints, `cb-ctx` tool-call pairing invariants, window-proportional spill, one-shot hint firing & reset, relay-leg archive + clean reboot, `--verify-cmd` pass/retry/fail, and `guided` schema validation.

---

## 8. Non-Goals

- **No silent change to `pure` mode:** Frontier users pay zero extra tokens, zero extra tools, zero extra reminders.
- **No lossy auto-summarization by default:** Raw legs stay verbatim on disk in `log/legs/`.
- **No persistent `<system-reminder>` spam:** Hints fire once per state transition and vanish as soon as the loop recovers.
- **No npm dependencies:** Pure Node.js `>=18` built-ins only.
