# Crewbus Freehand Harness Specification

> **Status:** Active design spec (replaces the previous `WORKER_AUTO_RESILIENCE_SPEC.md`).  
> **Primary reference:** *Freehand: The Bitter Lesson Comes to Agent Harnesses* ([arXiv:2612.02442v2](https://arxiv.org/abs/2612.02442v2), Zeng et al., Dec 2026).  
> **Codebase baseline:** `crewbus` v12.0.0 (zero-dependency Node.js `>=18` ESM).

---

## 1. Design Thesis

Crewbus adopts the **Freehand** thesis:

> *Give the model a shell, its own memory, and a meter — and let it decide everything else.*

The paper audits eight mainstream harnesses (Codex CLI, Gemini CLI, Claude Code, DeepSeek Harness, OpenCode, Pi, GitHub Copilot CLI, Aider) and identifies three axes where harnesses make decisions *before* seeing the task:

| Axis | Mainstream Presets | Freehand Replacement |
| :--- | :--- | :--- |
| **A1 — Strategy** | Multi-thousand-word prompts (`~5.2K–15.1K` static prefix tokens with tools), mandated workflows, recurring `<system-reminder>` loops. | `~200`-word descriptive runtime prompt (`~0.35K` tokens). Zero workflow prescriptions, zero reminders. |
| **A2 — Execution** | 10–34 specialized tools + fixed command timeouts (e.g. 30s/120s cutoffs that trigger polling storms). | Single `bash(command, timeout_s?)` primitive. The model sets `timeout_s` per call (`1`–`86400`, default `120`). |
| **A3 — Working Memory** | Append-only history + threshold-triggered auto-compaction (80%–90% window or `window - 16K/33K`). | Editable `transcript.json` in the provider's native message schema + a one-line per-turn resource meter footer. |

### Empirical Grounding (from arXiv:2612.02442v2)

- **Frontier models:** Across 11 frontier model–benchmark settings (GPT-6-astra, Claude Opus 5.5, Gemini 4 Carbon on Terminal-Bench 4, TB-Science, ALE, OSWorld 2.1, AutomationBench), Freehand outperformed each model's first-party harness in **all 11 settings** (`+5.1 pp` mean score, `-45%` mean per-task cost, `17%–62%` faster in controlled lockstep reruns).
- **Crutch-to-cage reversal:** On lower-tier models (GPT-6 Sol, Claude Sonnet 5.5, DeepSeek V4.1 Flash on TB4), first-party harnesses won by **`+5.1` to `+6.7 pp`**. Therefore, Freehand mode **must be opt-in / selectable**, never blindly forced on weaker models.
- **Ablation attribution:**
  - Removing context self-management (falling back to 90% auto-compaction) kept accuracy similar but raised cost (`+18%` ALE, `+5%` TB4).
  - Re-adding Codex's prompt + specialized tools dropped accuracy (`-3.8 pp` ALE, `-2.5 pp` TB4) and inflated cost (`+67%` / `+52%`).
  - Keeping bash-only with a fixed 30s timeout (`mini-swe-agent`) trailed Freehand by `-3.5 pp` at `+30%` cost.
- **Boundaries stay with the host:** Freehand deliberately omits in-prompt approval rituals and domain tools; permissions, sandboxing, credential scrubbing, and hard total budgets remain enforced by the **host environment** (`crewbus` already does credential scrubbing via `scrubChildEnv()`, git worktrees, and budget reaping).

---

## 2. Two-Tier Architecture in Crewbus

Crewbus supports two complementary execution tiers on the **same board, identity, and messaging protocol**:

### Tier 1 — Outer-Harness Mode (User Subscriptions via Installed CLIs)

Uses the existing `HARNESSES` list in [`bin/crewbus.js`](../bin/crewbus.js) (`opencode`, `claude`, `codex`, `antigravity`, `grok`, `cursor`, `qwen`, `deepseek`).

- **Preserves user subscriptions:** No OAuth token extraction or API key required.
- **What crewbus controls:**
  - Leaner, non-prescriptive boot prompts (removing rigid workflow mandates for frontier lanes).
  - **Self-readable meter (`crewbus meter`)**: Surfaces the lane's live budget/elapsed/log-estimated tokens and headroom so the agent can decide when to checkpoint, prune notes, or trigger a fresh leg.
  - **Model-driven resets / relays**: A worker can voluntarily checkpoint to the board (`--checkpoint`) and request a fresh session handoff (`crewbus respawn --fresh` / clean restart) before the inner CLI hits forced compaction.
  - **File-backed raw log memory**: Crewbus's board DMs, checkpoints, and `logs/<agent>-<stamp>.log` remain readable on disk via the shell (no lossy ingest-time extraction or dreaming wikis).
- **Accepted limitation:** The inner CLI still injects its own system prompt, built-in tool suite, and internal compaction threshold.

### Tier 2 — Native Freehand Driver (`--harness freehand`, BYO API Key)

A new zero-dependency Node.js driver added to `HARNESSES` in [`bin/crewbus.js`](../bin/crewbus.js) and [`bin/lib/freehand.js`](../bin/lib/freehand.js) (new module) for users who bring a direct API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or OpenAI-compatible `api_base`).

- **True Freehand loop:** Direct HTTP calls using Node's built-in `fetch` (zero npm dependencies, matching `package.json`).
- **Exact model-facing surface:**
  1. **~200-word descriptive system prompt** (`~350` static prefix tokens). No workflow rules, no runtime reminders.
  2. **Single tool schema:** `bash(command: string, timeout_s?: number)` (`timeout_s` in `[1, 86400]`, default `120`). On timeout, kill the full **process group** (`-pid` on POSIX; `taskkill /T /F` on Windows). Replying without a tool call terminates the loop cleanly.
  3. **Output overflow handling:** If stdout+stderr exceeds `40,000` chars, write the full output to `<session>/log/outputs/<call-id>.log`, middle-truncate the inline tool result, and include the path so the model can grep/inspect it directly.
  4. **Editable `transcript.json`:** Stored at `<session>/transcript.json` in the **provider's native message schema** (so base64 image blocks work natively without a vision tool).
     - After each turn, write `transcript.json` and record its SHA-256 hash.
     - After bash tool calls finish, re-hash `transcript.json`.
     - If the hash changed: parse JSON; on success, replace prior messages, preserve messages appended during the current turn, and append `[harness] loaded your edited transcript.json (OLD -> NEW items)`.
     - If JSON is invalid: keep the previous transcript and append a parse-error note.
     - If the provider API rejects the edited transcript: roll back to the last API-accepted snapshot and report the rejection.
     - **Compaction:** Disabled by default. No forced threshold auto-compaction.
  5. **One-line per-turn meter footer** appended after each turn:
     ```text
     [harness] turn {turn} | context {last_context_tokens} tokens | total in {input_tokens} (cached {cached_tokens}) out {output_tokens} | ${cost_usd} | {minutes} min elapsed
     ```
- **Session isolation & credential safety:**
  - `FREEHAND_SESSION` env var points to `<board>/worker-sessions/<agent>/freehand` (keeps system prompt session-independent for provider prefix caching).
  - Reuse `scrubChildEnv()` from [`bin/lib/spawn.js`](../bin/lib/spawn.js) so API keys are **never** leaked into the bash subprocess environment unless explicitly allowed.
  - Only send `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` to their native hosts unless the user explicitly sets `api_key_env` for a custom `api_base`.

---

## 3. Codebase Integration Points (Verified Against v12.0.0)

| Component | Existing File & Symbol | Change Needed |
| :--- | :--- | :--- |
| Harness registries (all must add `"freehand"`) | [`bin/crewbus.js`](../bin/crewbus.js) (`HARNESSES` line ~1508, `validDrivers` line ~3313, `cmdPool` line ~8022), [`bin/lib/spawn.js`](../bin/lib/spawn.js) (`KNOWN_HARNESS_DRIVERS` line ~983), [`bin/lib/supervisor-constants.js`](../bin/lib/supervisor-constants.js) (`SUPPORTED_HARNESSES` line ~68, `MODEL_AGNOSTIC_HARNESSES` line ~78), [`bin/lib/launch.js`](../bin/lib/launch.js) (driver metadata array line ~34), [`bin/lib/relay.js`](../bin/lib/relay.js) (`validHarnesses` line ~203), [`bin/lib/provider-errors.js`](../bin/lib/provider-errors.js) (`STRUCTURED_HARNESSES` line ~12), [`bin/lib/supervisor-plan.js`](../bin/lib/supervisor-plan.js) (`RESUME_HARNESSES` line ~16), [`packages/contracts/harness.json`](../packages/contracts/harness.json) | Add `"freehand"` consistently across CLI, spawn, launch, relay, supervisor, contracts, and provider-error registries. Mark `"freehand"` as model-agnostic in `MODEL_AGNOSTIC_HARNESSES`. |
| Web UI selector | [`bin/lib/web.js`](../bin/lib/web.js) (line ~893) | Add `<option value="freehand">Freehand (Direct API)</option>` to the launch studio harness selector. |
| `--max-turns` guard | [`bin/crewbus.js`](../bin/crewbus.js) (line ~3320) | Currently restricted to `claude/grok/qwen`; extend to allow `freehand`. |
| Worker spawning & respawn | [`bin/lib/spawn.js`](../bin/lib/spawn.js) (`buildSpawnTarget`, `buildRespawnTarget`, `bootWorker`, `scrubChildEnv`) | Add `freehand` targets launching `node <bin/lib/freehand.js> --session <dir>` (and resume via existing `transcript.json` on `buildRespawnTarget`). |
| Unbudgeted meter gap | [`bin/lib/spawn.js`](../bin/lib/spawn.js) (`workerStatus`, lines ~1828–1841) | Currently returns `budget: null` unless `budgetTokens`, `budgetMinutes`, or `deadlineAt` is set. For `crewbus meter` to act as a Freehand-style meter on *unbudgeted* Tier 1 lanes, compute `tokensEst` (log bytes / 4) and `elapsedMin` (from `budgetSince` or `spawnedAt`) unconditionally. |
| Meter CLI command | [`bin/crewbus.js`](../bin/crewbus.js) | Add `crewbus meter [--from <agent>] [--json]` reading `workerStatus()` + optional `freehand` exact token/cost ledger (`meter.json`). |
| Freehand runner | `bin/lib/freehand.js` *(new)* | Zero-dep native loop: provider adapters (Anthropic Messages, OpenAI Chat/Responses), single `bash` executor with process-group timeout, `transcript.json` hash/rollback loop, `log/outputs/` spill, per-turn meter footer, clean exit on no-tool-call. |
| Self-reset / relay hook | [`bin/lib/spawn.js`](../bin/lib/spawn.js) & [`bin/crewbus.js`](../bin/crewbus.js) | Support model-triggered clean leg handoff via existing `respawn --fresh` / checkpoint path for outer-harness mode. |
| Minimal prompt option | [`bin/lib/spawn.js`](../bin/lib/spawn.js) (`buildSpawnPrompt`) | Add `--prompt-mode minimal` (or default minimal for `freehand`) stripping prescriptive workflow prose while keeping board identity (`--from`, token path, brief). |
| Supervisor compatibility | [`bin/lib/supervisor-launch.js`](../bin/lib/supervisor-launch.js), [`bin/lib/provider-errors.js`](../bin/lib/provider-errors.js) | Classify direct-API HTTP 429/quota errors cleanly so `freehand` lanes integrate with existing pause/resume logic. |
| Stale doc references | [`README.md`](../README.md) (line ~687), [`docs/WORKER_AUTO.md`](./WORKER_AUTO.md) (line ~15), [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md) (line ~34) | Still describe `WORKER_AUTO_RESILIENCE_SPEC.md` as the *process resilience supervisor* spec; update those summaries when convenient. |

---

## 4. Non-Goals

- **No Hatchery-style ingestion/dreaming memory layer:** No background extraction, no vector stores, no automatic wiki consolidation. Working memory is `transcript.json` (in native Freehand) or the worker's own workspace/board files + raw logs (in outer-harness mode).
- **No third-party npm dependencies:** Maintain `crewbus`'s zero-dependency footprint using Node `>=18` built-ins (`fetch`, `crypto`, `fs`, `child_process`).
- **No OAuth scraping / subscription hijacking:** Native `freehand` requires explicit API keys; subscription users stay on Tier 1 outer-harness drivers.
- **No forced migration:** Existing harnesses and `--prompt-mode` defaults remain available for lower-tier models where first-party scaffolding still wins.

---

## 5. Security & Sandboxing

Consistent with the Freehand paper:
- Permissions, isolation, and hard spend ceilings live in the **environment**, not in prompt reminders.
- `freehand` inherits `crewbus`'s existing `scrubChildEnv()`, `--worktree` / `--branch` / `--isolate`, `--budget-tokens` / `--budget-minutes`, and `--max-turns`.
- API keys used by `bin/lib/freehand.js` remain in the parent runner process and are excluded from the child `bash` environment.
- No auto-approval bypasses or secret forwarding to untrusted `api_base` URLs.

---

## 6. Verification & Success Criteria

1. **Unit tests (`test/crewbus.freehand.mjs`):**
   - `transcript.json` hash detection, valid edit reload (preserving current-turn appends), invalid JSON rejection with note, API-rejection rollback to last accepted snapshot.
   - `bash` tool timeout (`timeout_s`) kills full process group; >40,000-char output spills to `log/outputs/` with middle truncation.
   - Meter footer formatting and `meter.json` accumulation across turns.
   - `crewbus meter --json` reads both `workerStatus()` estimates (Tier 1) and exact `meter.json` counters (Tier 2).
   - Credential scrubbing confirms `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` are absent in `bash` subprocess env.
2. **Mock-server E2E test:** Full multi-turn `freehand` run against a local mock HTTP endpoint (tool call → transcript edit → meter footer → no-tool-call clean exit).
3. **Existing test suite:** All existing `npm test` suites remain green with no regressions on Tier 1 harnesses.
