# Crewbus Web — Parity Spec

> **Status:** Design spec (grounded in `crewbus` v13.0.0).  
> **Last change to `bin/lib/web.js`:** `a36a99f` (2026-12-31) — `feat: implement Freehand harness driver, crewbus meter, and minimal prompt mode`.  
> **Last change to `assets/web/`:** `1c9e98d` (2026-12-10) — `feat(site): showcase CrewBus Web screenshots on the Apps tab`.  
> **Principle:** *Conditional controls, live read-only telemetry, zero new dependencies, backwards-compatible APIs.*

---

## 1. Commits Since Last `bin/lib/web.js` Change (`a36a99f..HEAD`)

15 commits have landed since `bin/lib/web.js` was last touched:

| Commit | Summary | Web Impact |
| :--- | :--- | :--- |
| `92a58a2` | `feat(freehand): implement assist/guided modes, $PATH helpers, relay legs, and --verify-cmd stop gate` | **Gap** — `web.js` and `launch.js` expose none of these options or telemetry. |
| `2d9e276` | `fix(freehand): bounce unknown/malformed tool calls, add maxOutputTokens, persist spawn opts + small-model spec` | **Gap** — `maxOutputTokens`, `provider`, `apiBase`, `apiKeyEnv` not wired in `validateLaunchPlan()` or `handleApiLaunch()`. |
| `15dcde2` | `Release v13.0.0: freehand harness, persistence docs, and index.html update` | **Gap** — `web.js` has zero `/api/meter` endpoint or `meter.json` panel despite `crewbus meter` shipping in v13. |
| `9465c42` | `Consolidate crewbus launch into crewbus spawn and remove launch CLI wrapper` | **Partial** — `POST /api/launch` stays for client/mobile compatibility, while UI copy/preview still says "Launch" everywhere. |
| `6c1084a` | `docs: update site/README for Freehand small-model modes, fix inbound links, add unified CLI spec` | None (docs only; note future REPL parity is separate). |
| `548d21c` | `Fix Windows cmd.exe quoting in freehand runBashTool` | None (runner fix). |
| `067dc05`, `b8a92f2`, `c2ce4f4`, `64a509d` | Launch → spawn test & doc migrations | None directly (UI labels noted below). |
| `5af572f`, `3331113`, `6107cc0`, `febfafa`, `aef10b6` | Marketing site (`index.html`, `documentation.html`, `blog/`), brand assets, stub cleanup | None (`assets/web/` screenshots are stale after UI updates). |

---

## 2. Grounded Parity Gaps (What Exists vs. What's Missing)

### 2.1 `bin/lib/launch.js` — `validateLaunchPlan()` (lines 306–400+)
Today `launchDrivers()` lists `freehand` ([`bin/lib/launch.js#L35`](../bin/lib/launch.js#L35)), and `HARNESS_MODELS` exists (line 88), **but `validateLaunchPlan()` does not parse or validate any Freehand or `promptMode` options:**
- `freehandMode` (`pure` | `assist` | `guided`, comma-cycled or single string)
- `contextWindow` (positive integer or comma-cycled list)
- `legThreshold` (`0.5..0.95`, default `0.85`)
- `noLegReset` (boolean)
- `verifyCmd` (string, optional)
- `maxVerifyRetries` (integer `>= 0`, default `2`)
- `maxOutputTokens` (positive integer, default `8192`)
- `provider` (`openai` | `anthropic`, optional)
- `apiBase` (valid `http(s)` URL, optional)
- `apiKeyEnv` (env var **name** only — never an actual secret value)
- `promptMode` (`standard` | `minimal`, optional)

### 2.2 `bin/lib/web.js` — `handleApiLaunch()` (lines 3168–3260)
`freehand` currently appears **only once** in the entire 3,280-line [`bin/lib/web.js`](../bin/lib/web.js#L894) (`<option value="freehand">Freehand (Direct API)</option>`).

In `handleApiLaunch()`:
- Dry-run preview (`buildSpawnTarget()` at lines 3205–3210) does **not** pass `provider`, `apiBase`, `apiKeyEnv`, `maxOutputTokens`, `freehandMode`, `contextWindow`, `legThreshold`, `noLegReset`, `verifyCmd`, `maxVerifyRetries`, or `promptMode`.
- Live spawn (`spawnOpts` at line 3255 → `bootWorker()`) drops all of those same fields — meaning launching a Freehand worker from Crewbus Web silently ignores small-model mode, context window, stop gate, and custom OpenAI-compatible endpoints.
- Comma-cycling for `freehandMode` and `contextWindow` must mirror `cmdSpawn` ([`bin/crewbus.js#L3506-L3538`](../bin/crewbus.js#L3506-L3538)) and `modelForIndex` / `reasoningForIndex`.

### 2.3 `bin/lib/web.js` — Zero Meter Telemetry (0 matches for `meter`)
There is **no** `/api/meter` endpoint and **no** meter readout anywhere in `bin/lib/web.js`, even though Freehand writes `worker-sessions/<agent>/meter.json` with:
- `turn`, `contextTokens`, `contextWindow`
- `inputTokens`, `cachedTokens`, `outputTokens`, `costUsd`
- `leg`, `failStreak`, `verifyAttempts`, `exitReason`

Outer-harness lanes also expose elapsed/budget/estimated-token telemetry via the same `crewbus meter` semantics.

### 2.4 `bin/lib/web.js` — Composer UI (lines 885–1005)
The composer toolbar supports harness chips, model select/custom input, reasoning effort (`low`–`max`/`none`), worker count stepper, and permission mode (`supervised`/`autoEdits`/`auto`/`full`), but has:
- No conditional Freehand settings drawer/row when `freehand` is selected.
- No `freehandMode` (`pure` / `assist` / `guided`) selector.
- No `contextWindow`, `legThreshold`, `noLegReset`, `verifyCmd`, `maxVerifyRetries`, `maxOutputTokens` inputs.
- No `provider`, `apiBase`, `apiKeyEnv` inputs (with an explicit note: *enter the env var name, never paste a secret key*).
- No `promptMode` (`standard` / `minimal`) toggle.
- No Freehand session inspector preview (live `meter.json`, `leg` count, `exitReason`, `failStreak`, spilled output path).

---

## 3. Target Design (Zero-Bloat Parity)

### 3.1 `validateLaunchPlan()` Extensions ([`bin/lib/launch.js`](../bin/lib/launch.js))
Add optional, backwards-compatible validation matching `cmdSpawn` exactly:
- Parse `freehandMode` / `freehandModes` (allow comma-separated list of `pure|assist|guided`).
- Parse `contextWindow` / `contextWindows` (positive integers, comma-separated).
- Validate `legThreshold` (`0.5..0.95`), `noLegReset` (boolean), `maxVerifyRetries` (integer `>= 0`), `maxOutputTokens` (positive integer).
- Validate `apiBase` with `new URL(apiBase)` (`http:` or `https:` only).
- Reject `apiBase` pointing at a non-native host without an explicit `apiKeyEnv` (matching `resolveProviderCredentials()` in [`bin/lib/freehand.js#L539-L541`](../bin/lib/freehand.js#L539-L541)).
- Reject `apiKeyEnv` if it looks like a raw key (e.g. contains `sk-`, whitespace, or fails `/^[A-Z_][A-Z0-9_]*$/i`) with a clear error message.
- Validate `promptMode` (`standard` | `minimal`).
- Emit a warning if `verifyCmd` is passed with `freehandMode: "pure"` (since the stop gate runs in `assist`/`guided` and `pure` is minimal by default — wait: in `bin/lib/freehand.js#L741`, `verifyCmd` actually runs whenever passed, so warn only if `verifyCmd` is set without `freehand` in `harnesses`).
- Attach all validated fields to `v.plan`.

### 3.2 `handleApiLaunch()` Wiring ([`bin/lib/web.js`](../bin/lib/web.js))
1. Per-worker index cycling in both dry-run (`buildSpawnTarget()`) and live (`spawnOpts` → `bootWorker()`):
   - `freehandMode: freehandModes.length ? freehandModes[i % freehandModes.length] : undefined`
   - `contextWindow: contextWindows.length ? contextWindows[i % contextWindows.length] : undefined`
2. Forward `provider`, `apiBase`, `apiKeyEnv`, `maxOutputTokens`, `legThreshold`, `noLegReset`, `verifyCmd`, `maxVerifyRetries`, and `promptMode` (defaulting to `"minimal"` when `driver === "freehand"` and omitted, matching `cmdSpawn` line 3535).
3. Include `freehandMode` and `contextWindow` in dry-run preview rows so users can verify mixed-tier plans (`pure,assist`) before clicking run.

### 3.3 New Read-Only Endpoint: `GET /api/meter` ([`bin/lib/web.js`](../bin/lib/web.js))
- Optional query param: `?agent=<name>` (omit to return all agents that have session metadata).
- Reads `<board>/worker-sessions/<agent>/meter.json` safely (read-only, skips missing/corrupt JSON without throwing).
- Returns JSON matching `crewbus meter --json`:
  ```json
  {
    "agents": {
      "w-1": {
        "source": "exact",
        "turn": 12,
        "contextTokens": 41200,
        "contextWindow": 64000,
        "inputTokens": 182000,
        "cachedTokens": 94000,
        "outputTokens": 9000,
        "costUsd": 0.0812,
        "leg": 2,
        "failStreak": 0,
        "verifyAttempts": 1,
        "exitReason": "completed"
      }
    }
  }
  ```
- Reuses existing auth/board guard conventions used by neighboring `GET /api/*` routes in `bin/lib/web.js`.

### 3.4 Composer UI — Conditional Freehand Panel ([`bin/lib/web.js`](../bin/lib/web.js))
Keep the default toolbar completely uncluttered for non-Freehand crews. Render a compact collapsible **`Freehand options`** row **only when `freehand` is in the selected harnesses**:
- **Mode:** `<select>` (`pure` default, `assist`, `guided`)
- **Context window:** numeric input (placeholder `e.g. 32768`, optional)
- **Verify cmd:** text input (placeholder `e.g. npm test`, optional)
- **Advanced toggle** (collapsed by default):
  - `provider` (`openai` / `anthropic`)
  - `apiBase` (optional custom OpenAI-compatible URL)
  - `apiKeyEnv` (env var **name** only, placeholder `OPENAI_API_KEY`)
  - `maxOutputTokens` (default `8192`)
  - `legThreshold` (default `0.85`) + `noLegReset` checkbox
  - `maxVerifyRetries` (default `2`)
  - `promptMode` (`minimal` default for Freehand / `standard`)

Wire values into the `POST /api/launch` JSON payload and clear/omit empty fields so `validateLaunchPlan()` stays clean.

### 3.5 Inspector & Worker Card Meter Readout
- Poll `GET /api/meter` on the existing refresh tick (no extra timer).
- On worker cards / inspector panel, display a single compact line when `meter.json` exists:
  `t12 · ctx 41k/64k (64%) · leg 2 · $0.08 · ok` (or `verify_failed` / `fail-streak 2` badge when non-zero).
- Keep exact `meter` JSON accessible inside the inspector for debugging.

### 3.6 API Compatibility & Terminology
- Keep `POST /api/launch` path and capability name `"launch"` unchanged so paired mobile/remote clients (`apps/mobile/`, `packages/contracts/`) continue working with zero breakage.
- Update button/heading copy only where purely cosmetic if desired (e.g. keeping "Launch Agents" is fine to avoid churn across existing web tests).

---

## 4. Implementation Map

1. **Phase 1 — Validation (`bin/lib/launch.js`):**
   - Extend `validateLaunchPlan()` with Freehand + `promptMode` fields, comma-cycling, `apiBase` origin check, and `apiKeyEnv` name-only validation.
2. **Phase 2 — Backend Wiring (`bin/lib/web.js`):**
   - Pass all validated Freehand options through `handleApiLaunch()` (both dry-run preview and live `bootWorker`).
   - Add read-only `GET /api/meter`.
3. **Phase 3 — UI (`bin/lib/web.js`):**
   - Add conditional `Freehand options` row + collapsed Advanced controls in composer.
   - Add compact meter line to worker cards/inspector powered by `GET /api/meter`.
4. **Phase 4 — Tests & Visual Refresh:**
   - Extend `test/crewbus.web-launch.mjs`: Freehand option validation, rejection of raw-key-like `apiKeyEnv`, rejection of custom `apiBase` without `apiKeyEnv`, dry-run preview of `pure,assist` comma-cycling, `promptMode` forwarding.
   - Extend `test/crewbus.web-panel.mjs`: `GET /api/meter` happy path + missing/corrupt `meter.json` resilience, conditional Freehand UI controls present.
   - Optionally refresh screenshots in `assets/web/` after UI ships.

---

## 5. Non-Goals

- **No browser-entered API secrets:** Never accept, store, or transmit raw API keys through the web UI — only `apiKeyEnv` variable names read on the host.
- **No breaking change to `POST /api/launch` or capability `"launch"`:** Existing mobile/remote pairing stays 100% compatible.
- **No frontend framework rewrite or build step:** Stay in single-file zero-dependency `bin/lib/web.js`.
- **No cluttered default toolbar:** Freehand-specific controls appear only when `freehand` is selected.
