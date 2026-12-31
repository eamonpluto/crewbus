# Crewbus Freehand Harness — Implementation Tasks

> **Status:** Active task list (replaces the previous `WORKER_AUTO_RESILIENCE_TASKS.md`).  
> **Companion spec:** [`docs/WORKER_AUTO_RESILIENCE_SPEC.md`](./WORKER_AUTO_RESILIENCE_SPEC.md)  
> **Paper:** *Freehand: The Bitter Lesson Comes to Agent Harnesses* ([arXiv:2612.02442v2](https://arxiv.org/abs/2612.02442v2))

---

## Phase 1 — Self-Readable Meter & Tier 1 Outer-Harness Foundations

*Goal: Give existing subscription-backed CLI harnesses a live Freehand-style meter, minimal prompt option, and model-driven relay/reset support.*

- [ ] **T1.1 — Add `crewbus meter` CLI command** (`bin/crewbus.js`, `bin/lib/spawn.js`)
  - Update `workerStatus()` (~1828–1841) or `crewbus meter` to compute `tokensEst` (log bytes / 4) and `elapsedMin` even when no `budgetTokens`/`budgetMinutes`/`deadlineAt` cap is set (currently returns `budget: null`).
  - If `<session>/meter.json` exists (Tier 2 `freehand`), prefer exact counters (`turn`, `contextTokens`, `inputTokens`, `cachedTokens`, `outputTokens`, `costUsd`, `elapsedMin`).
  - Support `--from <agent>` and `--json`.
- [ ] **T1.2 — Add `--prompt-mode minimal` option** (`bin/crewbus.js`, `bin/lib/spawn.js`)
  - Keep `buildSpawnPrompt()` default behavior unchanged for backward compatibility / lower-tier models.
  - When `--prompt-mode minimal` is set (and by default for `--harness freehand`), emit only board identity (`--from`, token path), the task brief, and a pointer to `crewbus meter` + raw board logs — removing prescriptive workflow prose.
- [ ] **T1.3 — Model-driven reset / relay handoff for Tier 1** (`bin/lib/spawn.js`, `bin/crewbus.js`)
  - Ensure a worker can checkpoint its state (`crewbus send --checkpoint`) and trigger a clean successor leg via existing `respawn --fresh` without losing its board identity or brief reference.
  - Document the outer-harness limitation clearly: inner CLIs still inject their own system prompt, built-in tools, and compaction threshold.

---

## Phase 2 — Native Freehand Runner (`bin/lib/freehand.js`)

*Goal: Zero-dependency direct-API driver implementing the full Freehand paper loop for BYO API-key users.*

- [ ] **T2.1 — Provider HTTP adapters** (`bin/lib/freehand.js`, zero npm deps via Node `fetch`)
  - Support **Anthropic Messages API** (`ANTHROPIC_API_KEY`).
  - Support **OpenAI Responses / Chat Completions API** (`OPENAI_API_KEY`, plus custom `api_base` + explicit `api_key_env`).
  - Enforce host-pinned credential forwarding: never send `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` to an arbitrary `api_base` unless explicitly opted in via `api_key_env`.
- [ ] **T2.2 — Descriptive ~200-word system prompt** (`bin/lib/freehand.js`)
  - Keep prompt static and session-independent (`$FREEHAND_SESSION/transcript.json` placeholder) for provider prefix caching.
  - Target `~350` total static prefix tokens (prompt + single tool schema).
  - Zero workflow rules, zero runtime reminders.
- [ ] **T2.3 — Single `bash(command, timeout_s?)` tool executor** (`bin/lib/freehand.js`)
  - `timeout_s` range `1..86400`, default `120`.
  - Kill full process group on timeout (`-pid` on POSIX; `taskkill /T /F` on Windows).
  - Spill output `> 40,000` chars to `<session>/log/outputs/<call-id>.log`, middle-truncate the inline tool result, and include the file path.
  - Reuse `scrubChildEnv()` so runner API keys never leak into the bash subprocess environment.
  - Clean exit when the model responds with no tool call.
- [ ] **T2.4 — Mutable `transcript.json` protocol** (`bin/lib/freehand.js`)
  - Persist conversation array in the provider's native message schema at `$FREEHAND_SESSION/transcript.json`.
  - Record SHA-256 hash after each write; re-hash after bash calls complete.
  - On valid edit: replace prior messages, preserve current-turn appends, append `[harness] loaded your edited transcript.json (OLD -> NEW items)`.
  - On invalid JSON: ignore edit, preserve prior transcript, append parse-error note.
  - On API rejection: roll back to the last API-accepted snapshot and report the error.
  - Disable threshold auto-compaction by default.
- [ ] **T2.5 — Per-turn meter footer & `meter.json` ledger** (`bin/lib/freehand.js`)
  - Append after each turn:
    ```text
    [harness] turn {turn} | context {last_context_tokens} tokens | total in {input_tokens} (cached {cached_tokens}) out {output_tokens} | ${cost_usd} | {minutes} min elapsed
    ```
  - Atomically persist exact cumulative counters to `<session>/meter.json` for `crewbus meter`.

---

## Phase 3 — Crewbus CLI & Supervisor Integration

*Goal: Make `freehand` a first-class harness in `crewbus` alongside the 8 existing CLIs.*

- [ ] **T3.1 — Register `"freehand"` across all harness registries**
  - `bin/crewbus.js`: `HARNESSES` (~1508), `validDrivers` (~3313), `cmdPool` (~8022), and `--max-turns` guard (~3320).
  - `bin/lib/spawn.js`: `KNOWN_HARNESS_DRIVERS` (~983).
  - `bin/lib/supervisor-constants.js`: `SUPPORTED_HARNESSES` (~68) and `MODEL_AGNOSTIC_HARNESSES` (~78).
  - `bin/lib/launch.js`: driver metadata array (~34).
  - `bin/lib/relay.js`: `validHarnesses` (~203).
  - `bin/lib/provider-errors.js`: `STRUCTURED_HARNESSES` (~12).
  - `bin/lib/supervisor-plan.js`: `RESUME_HARNESSES` (~16).
  - `packages/contracts/harness.json` and `bin/lib/web.js` (~893 launch dropdown).
  - Wire `--provider`, `--api-base`, and `--api-key-env` flags through `spawn` / `launch`.
- [ ] **T3.2 — Add `freehand` spawn & respawn plans** (`bin/lib/spawn.js`)
  - `buildSpawnTarget`: spawn `node <bin/lib/freehand.js> --session <dir> ...` with `FREEHAND_SESSION` set and `cwd` pointing to the worker's workspace/worktree.
  - `buildRespawnTarget`: resume existing `$FREEHAND_SESSION/transcript.json` (or reset cleanly on `--fresh`).
  - Stamp `worker-sessions/<agent>.json` so `spawn-status`, `spawn-kill`, `respawn`, and `meter` work uniformly.
- [ ] **T3.3 — Supervisor & provider-error integration** (`bin/lib/provider-errors.js`, `bin/lib/supervisor-launch.js`)
  - Ensure HTTP `429` / quota exhaustion responses from direct API calls classify cleanly for the existing pause/resume store.
- [ ] **T3.4 — Refresh stale doc pointers**
  - Update `README.md` (~687), `docs/WORKER_AUTO.md` (~15), and `docs/ARCHITECTURE.md` (~34) so they no longer describe `WORKER_AUTO_RESILIENCE_SPEC.md` as the old supervisor-only spec.

---

## Phase 4 — Tests & Verification

- [ ] **T4.1 — Create `test/crewbus.freehand.mjs`**
  - Unit tests for `transcript.json` hash detection, edit reload, invalid JSON handling, and API-rejection rollback.
  - Unit tests for `bash` timeout process-group kill and `> 40,000`-char output spill + middle truncation.
  - Unit tests for credential scrubbing (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY` absent in child shell).
  - Unit tests for `meter.json` + meter footer formatting + `crewbus meter --json` (both Tier 1 and Tier 2).
  - Mock HTTP server E2E test: tool call → `transcript.json` edit → meter footer → clean exit on no-tool-call.
- [ ] **T4.2 — Register suite in `package.json` `scripts.test` and verify full suite green**
  - Ensure zero regressions across existing Tier 1 harness tests.
