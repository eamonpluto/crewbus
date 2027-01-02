# Crewbus Mobile & Contracts — Parity Spec

> **Status:** Design spec (grounded in `crewbus` v13.0.0, after web parity commit `1ef63aa`).  
> **Last change to `apps/mobile/` and `packages/`:** `a36a99f` (2026-12-31) — `feat: implement Freehand harness driver, crewbus meter, and minimal prompt mode`.  
> **Principle:** *Conditional controls, read-only live meter telemetry, no secrets on device, contract-first parity.*

---

## 1. Grounded Parity Gaps

### 1.1 `packages/contracts/` (Shared Schema Drift)
- [`packages/contracts/harness.json`](../packages/contracts/harness.json#L135-L152): Lists `freehand`, but `spawnArgs` / `resumeArgs` omit `--freehand-mode`, `--context-window`, `--leg-threshold`, `--no-leg-reset`, `--verify-cmd`, `--max-verify-retries`, and `--max-output-tokens`.
- [`packages/contracts/launch.json`](../packages/contracts/launch.json#L9): `optional` list omits `freehandMode`, `freehandModes`, `contextWindow`, `contextWindows`, `legThreshold`, `noLegReset`, `verifyCmd`, `maxVerifyRetries`, `maxOutputTokens`, `provider`, `apiBase`, `apiKeyEnv`, and `promptMode`.
- [`packages/contracts/supervisor.json`](../packages/contracts/supervisor.json#L21-L25): `fields` lists omit the persisted `launchSpec` fields (`provider`, `apiBase`, `apiKeyEnv`, `maxOutputTokens`, `freehandMode`, `contextWindow`, `legThreshold`, `noLegReset`, `verifyCmd`, `maxVerifyRetries`).

### 1.2 `apps/mobile/src/api/client.js` (Missing Meter API)
`createApiClient()` ([`apps/mobile/src/api/client.js#L50`](../apps/mobile/src/api/client.js#L50)) has no method calling the new read-only `GET /api/meter` endpoint added in `bin/lib/web.js` (`1ef63aa`).

### 1.3 `apps/mobile/src/screens/LaunchScreen.jsx`
- **0 matches** for `freehand`, `reasoning`, `contextWindow`, `legThreshold`, `noLegReset`, `verifyCmd`, `maxVerifyRetries`, `maxOutputTokens`, `apiBase`, `apiKeyEnv`, or `promptMode`.
- Cannot select `reasoning` effort (missing since `b495603`).
- Cannot select Freehand capability mode (`pure` / `assist` / `guided`), context window, `--verify-cmd`, or custom endpoint options when `freehand` is selected.

### 1.4 `apps/mobile/src/screens/FleetScreen.jsx`
- **0 matches** for `meter`. Worker rows do not show live `turn`, `ctx`, `leg`, `costUsd`, `failStreak`, or `exitReason`.

---

## 2. Target Design (Minimal, Zero-Bloat Parity)

### 2.1 Update Shared Contracts (`packages/contracts/`)
1. **`harness.json`:** Update `freehand.spawnArgs` and `freehand.resumeArgs` to document `[--freehand-mode <pure|assist|guided>] [--context-window <n>] [--leg-threshold <r>] [--no-leg-reset] [--verify-cmd <cmd>] [--max-verify-retries <n>] [--max-output-tokens <n>]`.
2. **`launch.json`:** Add `freehandMode`, `freehandModes`, `contextWindow`, `contextWindows`, `legThreshold`, `noLegReset`, `verifyCmd`, `maxVerifyRetries`, `maxOutputTokens`, `provider`, `apiBase`, `apiKeyEnv`, and `promptMode` to `optional` with concise descriptions.
3. **`supervisor.json`:** Add the persisted Freehand fields to `launchSpec` / `desired` `fields` lists so mobile/runtime contracts match `bin/lib/spawn.js`.
4. Run `npm run vendor` (if contracts are vendored into `apps/mobile/src/vendor/`).

### 2.2 API Client (`apps/mobile/src/api/client.js`)
Add a single read-only method on the object returned by `createApiClient()`:
- `getMeter(agent = null)` → `GET /api/meter` (or `GET /api/meter?agent=<encoded>`).
- Graceful fallback if connected to an older host returning `404`.

### 2.3 Launch Screen (`apps/mobile/src/screens/LaunchScreen.jsx`)
1. **Reasoning chips (all harnesses):** Compact row (`default`, `low`, `medium`, `high`, `xhigh`, `max`, `none`), omitted from payload when `default`.
2. **Conditional Freehand section (rendered only when `selectedHarnesses.includes('freehand')`):**
   - **Mode chips:** `pure` (default) | `assist` | `guided`.
   - **Context window:** numeric `TextInput` (optional, placeholder `32768`).
   - **Verify cmd:** single-line `TextInput` (optional, placeholder `npm test`).
   - **Collapsible Advanced section** (closed by default):
     - `provider` (`default` / `openai` / `anthropic`)
     - `apiBase` (custom OpenAI-compatible URL)
     - `apiKeyEnv` (env var **name** only — never a raw API key)
     - `maxOutputTokens` (optional, default `8192`)
     - `legThreshold` (optional, default `0.85`) + `noLegReset` toggle
     - `maxVerifyRetries` (optional, default `2`)
     - `promptMode` (`auto` / `minimal` / `standard`)
3. Omit empty fields from the `POST /api/launch` payload so `validateLaunchPlan()` stays clean.

### 2.4 Fleet Screen (`apps/mobile/src/screens/FleetScreen.jsx`)
- Fetch `client.getMeter()` alongside the existing fleet refresh (no extra polling timer).
- On any worker row with a `meter` entry, show one compact summary line:
  `t12 · ctx 41k/64k (64%) · leg 2 · $0.08 · ok`
- Highlight non-zero `failStreak` or `exitReason: "verify_failed"` with the existing warning/error tint.

---

## 3. Implementation Map

1. **Phase 1 — Contracts:** Update `packages/contracts/{harness,launch,supervisor}.json`.
2. **Phase 2 — Mobile API Client:** Add `getMeter(agent)` to `apps/mobile/src/api/client.js`.
3. **Phase 3 — Mobile UI:**
   - Add reasoning chips + conditional Freehand options (and collapsed Advanced section) to `apps/mobile/src/screens/LaunchScreen.jsx`.
   - Add compact meter summary line to worker rows in `apps/mobile/src/screens/FleetScreen.jsx`.
4. **Phase 4 — Verification:**
   - Run `node apps/mobile/scripts/check.mjs` and `node test/crewbus.mobile-client.mjs`.
   - Confirm `apiKeyEnv` never accepts raw `sk-` keys (already enforced server-side by `validateLaunchPlan()`, plus client-side hint).

---

## 4. Non-Goals

- **No raw API keys on mobile:** Only `apiKeyEnv` variable names are ever sent.
- **No breaking change to `POST /api/launch` or pairing capabilities.**
- **No cluttered default Launch screen:** Freehand options appear only when `freehand` is selected.
- **No new npm dependencies.**
