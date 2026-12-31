// bin/lib/supervisor-plan.js — pure deterministic lifecycle planner for the
// CrewBus supervisor. Inputs are snapshots/documents; outputs are state
// patches, provider-pause events, and launch/stop actions. No board IO.
// Encodes spec §6/§7 rules; the reconciler only executes planned actions.

import {
  DEFAULT_POLICY, SUPPORTED_HARNESSES, UNCERTAIN_GRACE_MS, WORKER_DESIRED_STATES,
} from "./supervisor-constants.js";
import { effectivePolicy, manifestManaged } from "./crew-store.js";
import {
  resolveQuotaScope, deterministicJitter, quotaFailureTransition, applyPauseEvent,
} from "./provider-limits.js";
import { sanitizeProviderMessage } from "./provider-errors.js";

// Harnesses that support session resume (mirrors packages/contracts/harness.json).
export const RESUME_HARNESSES = Object.freeze(["opencode", "claude", "codex", "grok", "qwen", "deepseek"]);

const TERMINAL_PHASES = new Set(["completed", "stopped", "exhausted", "needs_attention"]);
const POOL_DONE_PHASES = new Set(["completed", "exited", "stopped"]);

function nowMsOf(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

function iso(ms) { return new Date(ms).toISOString(); }

function parseMs(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (typeof v === "string") return Date.parse(v);
  return NaN;
}

function clone(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

function blankLane(scope = null) {
  return {
    phase: "pending",
    runId: null,
    pid: null,
    hostId: null,
    bootId: null,
    startedAt: null,
    attempts: 0,
    respawns: 0,
    consecutiveRespawns: 0,
    lastError: null,
    failureClass: null,
    nextAttemptAt: null,
    quotaScope: scope,
    quotaFailures: 0,
    quotaBlockedUntil: null,
    healthySince: null,
    sessionId: null,
    completedAt: null,
    reason: null,
    logPath: null,
  };
}

function initialScopes(providerLimits) {
  if (!providerLimits || typeof providerLimits !== "object") return {};
  if (providerLimits.scopes && typeof providerLimits.scopes === "object" && !Array.isArray(providerLimits.scopes)) {
    return clone(providerLimits.scopes);
  }
  if (providerLimits.state || providerLimits.pausedUntil) return {};
  return clone(providerLimits);
}

function activeScopePause(scopes, scope, now, maxWaitMs) {
  if (!scope || !scopes) return null;
  const e = scopes[scope];
  if (!e || typeof e !== "object") return null;
  const maxWait = Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : DEFAULT_POLICY.maxQuotaWaitMs;
  if (e.state === "manual_block" || e.manualRequired === true) {
    return { ...e, scope, active: true, manual: true };
  }
  if (e.state !== "auto_paused") return null;
  if (!e.pausedUntil) return { ...e, scope, active: true, manual: false };
  const until = parseMs(e.pausedUntil);
  if (!Number.isFinite(until) || until <= now) return null;
  if (until - now > maxWait) {
    return { ...e, scope, active: true, manual: true, manualRequired: true, state: "manual_block", reason: "reset_too_far" };
  }
  return { ...e, scope, active: true, manual: false, pauseUntilMs: until };
}

function safeScopeFor(spec) {
  try {
    return resolveQuotaScope(spec || {});
  } catch {
    const h = String((spec && spec.harness) || "unknown").toLowerCase().replace(/[^a-z0-9._:-]/g, "-").slice(0, 32) || "unknown";
    return `harness:${h}`;
  }
}

function snapshotFor(laneSnapshots, crewId, lane) {
  if (!laneSnapshots) return null;
  let group = laneSnapshots[crewId];
  if (!group && crewId === "orchestrator" && laneSnapshots.orchestrator && typeof laneSnapshots.orchestrator.alive === "boolean") {
    group = laneSnapshots.orchestrator;
  }
  if (!group && crewId === "orchestrator" && laneSnapshots.__orchestrator__) group = laneSnapshots.__orchestrator__;
  if (!group || typeof group !== "object") return null;
  if (typeof group.alive === "boolean") return group;
  if (group[lane] && typeof group[lane] === "object") return group[lane];
  return null;
}

function sanitizeErr(msg) {
  if (msg === undefined || msg === null || msg === "") return null;
  return sanitizeProviderMessage(String(msg), 500);
}

function budgetFor(snapshot, lane, manifest, worker, now) {
  if (snapshot && snapshot.budget && typeof snapshot.budget === "object") return snapshot.budget;
  const budgetTokens = lane.budgetTokens ?? (worker && worker.budgetTokens) ?? (manifest && manifest.orchestrator && manifest.orchestrator.budgetTokens);
  const budgetMinutes = lane.budgetMinutes ?? (worker && worker.budgetMinutes) ?? (manifest && manifest.orchestrator && manifest.orchestrator.budgetMinutes);
  const deadlineAt = lane.deadlineAt ?? lane.budgetDeadline ?? (worker && worker.deadlineAt) ?? (manifest && manifest.orchestrator && manifest.orchestrator.deadlineAt);
  const since = lane.startedAt || lane.healthySince || null;
  const elapsedMin = since ? (now - parseMs(since)) / 60000 : null;
  const pastDeadline = !!(deadlineAt && now > parseMs(deadlineAt));
  const overMinutes = Number.isFinite(budgetMinutes) && elapsedMin !== null && elapsedMin > budgetMinutes;
  return { budgetTokens: budgetTokens ?? null, budgetMinutes: budgetMinutes ?? null, deadlineAt: deadlineAt || null, overTokens: false, overMinutes, pastDeadline, exceeded: !!(pastDeadline || overMinutes) };
}

function budgetReason(budget) {
  if (budget && budget.pastDeadline) return "deadline";
  return "budget";
}

// Inputs:
//   manifests, runtimes (map crewId -> runtime doc), orchestratorRuntime,
//   laneSnapshots (map crewId -> lane -> observation; snapshot.providerFailure
//   may carry classifyProviderFailure output), providerLimits, unresolvedRuns,
//   now, uncertainGraceMs.
export function planReconcile(input = {}) {
  const now = nowMsOf(input.now);
  const nowIso = iso(now);
  const manifests = Array.isArray(input.manifests) ? input.manifests.slice().sort((a, b) =>
    String((a && a.createdAt) || "").localeCompare(String((b && b.createdAt) || "")) ||
    String((a && a.id) || "").localeCompare(String((b && b.id) || ""))) : [];
  const runtimes = input.runtimes && typeof input.runtimes === "object" ? input.runtimes : {};
  const snapshots = input.laneSnapshots || {};
  const scopes = initialScopes(input.providerLimits);
  const unresolved = Array.isArray(input.unresolvedRuns) ? input.unresolvedRuns : [];
  const uncertainGraceMs = Number.isFinite(input.uncertainGraceMs) ? input.uncertainGraceMs : UNCERTAIN_GRACE_MS;

  const updates = new Map(); // key -> { crewId, lane, patch, reason }
  const laneState = new Map(); // key -> state object
  const providerLimitUpdates = [];
  const actions = [];
  const manifestUpdates = [];
  let orchestratorAction = null;
  let orchestratorDesired = null;

  const keyOf = (crewId, lane) => `${crewId}\u0000${lane}`;

  function laneKeyState(crewId, lane) {
    return laneState.get(keyOf(crewId, lane));
  }

  function applyPatch(crewId, lane, patch, reason, opts = {}) {
    const k = keyOf(crewId, lane);
    let st = laneState.get(k);
    if (!st) {
      st = blankLane();
      laneState.set(k, st);
    }
    const changed = {};
    for (const [prop, val] of Object.entries(patch || {})) {
      if (val === undefined) continue;
      const old = st[prop];
      if (old === val) continue;
      // Ignore equivalent null/undefined.
      if ((old === undefined || old === null) && (val === null)) continue;
      st[prop] = val;
      changed[prop] = val;
    }
    if (Object.keys(changed).length === 0) return false;
    if (!opts.noRecord) {
      const cur = updates.get(k);
      if (cur) {
        Object.assign(cur.patch, changed);
        if (reason) cur.reason = reason;
      } else {
        updates.set(k, { crewId, lane, patch: changed, reason: reason || null });
      }
    }
    return true;
  }

  function unresolvedFor(crewId, lane) {
    let best = null;
    for (const r of unresolved) {
      if (!r || r.crewId !== crewId || r.lane !== lane) continue;
      if (r.phase !== "intent" && r.phase !== "uncertain") continue;
      const t = parseMs(r.requestedAt || r.at || r.updatedAt);
      if (!best || (Number.isFinite(t) ? t : 0) > (Number.isFinite(parseMs(best.requestedAt || best.at)) ? parseMs(best.requestedAt || best.at) : 0)) best = r;
    }
    return best;
  }

  function scopeKeyFor(crewId, lane, spec, rtLane) {
    const explicit = rtLane && rtLane.quotaScope && rtLane.quotaScope !== "null" ? rtLane.quotaScope : null;
    return explicit || safeScopeFor(spec || {});
  }

  function resumeModeFor(spec, sessionId, policy, isInitial) {
    const harness = (spec && spec.harness) || "";
    const canResume = RESUME_HARNESSES.includes(harness) && !!sessionId && policy.resumeSession !== false;
    if (isInitial) return { mode: "fresh", reason: "initial" };
    if (canResume) return { mode: "resume", reason: "session_resume" };
    if (policy.freshFallback === false) return { mode: null, reason: "fresh_fallback_disabled" };
    return { mode: "fresh", reason: "rehydrate" };
  }

  function deferForPause(crewId, lane, patchBase, pause, scope, policy) {
    const st = laneKeyState(crewId, lane) || {};
    if (pause && pause.manual) {
      // Manual blocks have no expiry; clear nextAttemptAt so operator clear
      // triggers an immediate next-tick retry (clear-limit also resets it).
      applyPatch(crewId, lane, { ...patchBase, nextAttemptAt: null }, "scope_manual_block");
      return true;
    }
    if (pause && pause.auto) {
      const untilMs = parseMs(pause.pausedUntil);
      if (Number.isFinite(untilMs)) {
        const jitter = lane === "orchestrator" ? 0 : deterministicJitter(scope, lane, pause.pausedUntil, policy.quotaResumeJitterMs);
        const candidate = untilMs + jitter;
        const curMs = parseMs(st.nextAttemptAt);
        const next = Number.isFinite(curMs) && curMs > candidate ? curMs : candidate;
        applyPatch(crewId, lane, { ...patchBase, nextAttemptAt: iso(next) }, "scope_paused_defer");
        return true;
      }
    }
    return false;
  }

  function classifyQuotaFailure({ crewId, lane, scope, policy, laneRt, failure, runId, pauseScope, patchBase, recordPause = true }) {
    const existingPause = activeScopePause(scopes, scope, now, policy.maxQuotaWaitMs);
    const tr = quotaFailureTransition({
      laneState: laneRt,
      policy,
      lane,
      scope,
      failure,
      runId,
      now,
      scopePause: existingPause,
    });
    if (!tr || tr.outcome === "bypass") return { bypass: true, lanePatch: tr ? tr.lanePatch : null, tr };
    applyPatch(crewId, lane, { ...(patchBase || {}), ...(tr.lanePatch || {}), quotaScope: scope }, tr.reason || tr.outcome);
    if (tr.pauseEvent && recordPause) {
      scopes[scope] = applyPauseEvent(scopes[scope], tr.pauseEvent, now);
      providerLimitUpdates.push({ scope, event: tr.pauseEvent, reason: tr.reason || tr.outcome });
    }
    return { bypass: false, tr, outcome: tr.outcome };
  }

  function handleWorkerLane(manifest, worker, rt) {
    const crewId = manifest.id;
    const lane = worker.name;
    const policy = effectivePolicy(manifest);
    const k = keyOf(crewId, lane);
    const curRt = rt && rt.lanes && rt.lanes[lane] ? rt.lanes[lane] : null;
    const initial = { ...blankLane(curRt && curRt.quotaScope ? curRt.quotaScope : null), ...(curRt || {}) };
    laneState.set(k, clone(initial));
    let laneRt = laneState.get(k);
    const snap = snapshotFor(snapshots, crewId, lane);
    const scope = scopeKeyFor(crewId, lane, worker, curRt);
    const desired = worker.desired || (manifest.kind === "pool" ? "queued" : "running");
    const lifetime = worker.lifetime || "oneshot";

    // Terminal desired/manifest states first (precedence).
    if (manifest.state === "completed" || desired === "completed") {
      applyPatch(crewId, lane, { phase: "completed", nextAttemptAt: null, reason: desired === "completed" ? "desired_completed" : "manifest_completed", completedAt: laneRt.completedAt || nowIso }, "completed");
      return;
    }
    if (manifest.state === "stopped" || desired === "stopped") {
      applyPatch(crewId, lane, { phase: "stopped", nextAttemptAt: null, reason: desired === "stopped" ? "desired_stopped" : "manifest_stopped" }, "stopped");
      return;
    }
    if (manifest.state === "failed" || manifest.state === "needs_attention") {
      if (laneRt.phase !== "completed" && laneRt.phase !== "stopped") {
        applyPatch(crewId, lane, { phase: "needs_attention", nextAttemptAt: null, reason: manifest.state }, `manifest_${manifest.state}`);
      }
      return;
    }
    if (manifest.state !== "active") return;

    // Pool queued workers are handled in the pool pass after live capacity is known.
    if (desired === "queued" && manifest.kind === "pool") {
      if (laneRt.phase === "pending" && !laneRt.quotaScope) applyPatch(crewId, lane, { quotaScope: scope }, "scope");
      return;
    }
    if (desired === "queued") {
      // Non-pool queued: wait; operator/planner pool only.
      return;
    }

    const aliveMatching = !!(snap && snap.alive && !snap.stale && !snap.bootMismatch && !snap.hostMismatch);
    const reply = snap && snap.reply ? snap.reply : null;
    const budget = budgetFor(snap, laneRt, manifest, worker, now);

    // Reply: oneshot completes; persistent keeps being supervised.
    if (reply && lifetime === "oneshot") {
      applyPatch(crewId, lane, {
        phase: "completed", completedAt: laneRt.completedAt || nowIso, nextAttemptAt: null,
        quotaBlockedUntil: null, reason: "reply",
      }, "reply");
      return;
    }

    // Budget/deadline is wall-clock and outranks liveness for action (no restart).
    if (budget && budget.exceeded) {
      applyPatch(crewId, lane, {
        phase: "exhausted", nextAttemptAt: null, reason: budgetReason(budget),
        lastError: "budget/deadline exceeded",
      }, "budget");
      if (aliveMatching) {
        actions.push({
          type: "stop_lane", crewId, lane, name: lane, pid: (laneRt.pid || snap.pid || null),
          reason: budgetReason(budget), hostId: laneRt.hostId || null,
          bootId: laneRt.bootId || null, startedAt: laneRt.startedAt || null,
        });
      }
      return;
    }

    // Sticky terminal phases: only operator resume/reset/rearm clears them.
    if (TERMINAL_PHASES.has(laneRt.phase)) {
      if (aliveMatching && laneRt.phase === "needs_attention") {
        // A matching live process is still real; adopt it rather than launching.
        applyPatch(crewId, lane, { phase: "running", nextAttemptAt: null, reason: null }, "adopt");
      }
      return;
    }

    if (aliveMatching) {
      const startedMs = parseMs(laneRt.startedAt || laneRt.healthySince);
      const healthyMs = policy.healthyResetMs;
      const patch = {
        phase: "running",
        pid: snap.pid ?? laneRt.pid ?? null,
        nextAttemptAt: null,
        quotaBlockedUntil: null,
        reason: null,
        healthySince: laneRt.healthySince || laneRt.startedAt || nowIso,
      };
      if (laneRt.failureClass) patch.failureClass = null;
      if (laneRt.phase !== "running" || !laneRt.failureClass) {
        // typing: clear stale lastError when adopted
      }
      applyPatch(crewId, lane, patch, laneRt.phase === "running" ? "healthy" : "adopt");
      const healthyBaseMs = Number.isFinite(startedMs) ? startedMs : parseMs(laneRt.healthySince);
      if (Number.isFinite(healthyBaseMs) && healthyMs > 0 && now - healthyBaseMs >= healthyMs) {
        const resets = {};
        if ((laneRt.consecutiveRespawns || 0) !== 0) resets.consecutiveRespawns = 0;
        if ((laneRt.quotaFailures || 0) !== 0) resets.quotaFailures = 0;
        if (laneRt.failureClass) resets.failureClass = null;
        if (laneRt.phase === "running" && laneRt.lastError) resets.lastError = null;
        if (Object.keys(resets).length) applyPatch(crewId, lane, resets, "healthy_reset");
      }
      return;
    }

    // Dead lane from here on.
    if (laneRt.phase === "stopped" || laneRt.phase === "completed") return;

    // Unresolved run intent -> short uncertain grace; never relaunch blindly
    // in the same tick.
    const unres = unresolvedFor(crewId, lane);
    if (unres) {
      const reqMs = parseMs(unres.requestedAt || unres.at);
      if (Number.isFinite(reqMs) && now - reqMs <= uncertainGraceMs) {
        applyPatch(crewId, lane, { phase: "uncertain", reason: "unresolved_intent" }, "uncertain");
        return;
      }
      // Past grace: evidence check is represented by laneSnapshots (if alive
      // it was handled above). Fall through to recovery.
    }

    // Provider failure classification (only for dead, unreplied, non-budget).
    const pf = snap && (snap.providerFailure || snap.classification) ? (snap.providerFailure || snap.classification) : null;
    let bypassPatch = null;
    if (pf && pf.class && policy.respectProviderLimits !== false) {
      laneRt = laneKeyState(crewId, lane);
      const res = classifyQuotaFailure({
        crewId, lane, scope, policy, laneRt,
        failure: pf,
        runId: laneRt.runId || (snap && snap.runId) || null,
        pauseScope: scope,
        patchBase: {},
      });
      if (!res.bypass) return;
      bypassPatch = res.lanePatch || null;
    } else if (pf && pf.class && policy.respectProviderLimits === false) {
      // Entire quota path (classification + pause gating) bypassed for crew.
      bypassPatch = { failureClass: pf.class, lastError: sanitizeErr(pf.message) };
    }

    // Existing quota_blocked waiting lane: no new failure classification.
    if (laneRt.phase === "quota_blocked") {
      // Handled in the launch/evaluation pass using final shared pause state.
      return;
    }

    // Ordinary crash / transient provider failure / initial launch path.
    const failureClass = (pf && pf.class) || (bypassPatch && bypassPatch.failureClass) || (laneRt.attempts > 0 || laneRt.runId ? "unknown_crash" : null);
    const lastError = (pf && pf.message ? sanitizeErr(pf.message) : (bypassPatch && bypassPatch.lastError)) ||
      (laneRt.attempts > 0 ? "lane process exited without a completion reply" : null);
    const hasLaunched = (laneRt.attempts || 0) > 0 || !!laneRt.runId || !!laneRt.pid;
    const common = { failureClass, lastError };
    if (hasLaunched && ("failureClass" in bodyOf(bypassPatch) || true)) {
      // merge bypass patch fields (never overrides quota counters since bypass)
      if (bypassPatch) Object.assign(common, { failureClass: bypassPatch.failureClass || failureClass, lastError: bypassPatch.lastError || lastError });
    }
    if (!hasLaunched && laneRt.phase === "pending") {
      // initial launch candidate
      applyPatch(crewId, lane, { quotaScope: scope, ...(failureClass ? common : {}) }, "initial_pending");
      return;
    }
    if (!hasLaunched && !laneRt.runId && !laneRt.pid) {
      // e.g. phase uncertain after old intent, or exited before any launch
      applyPatch(crewId, lane, { quotaScope: scope, ...common }, "recover_initial");
      return;
    }
    if (policy.autoRespawn === false) {
      applyPatch(crewId, lane, { ...common, phase: "exited", nextAttemptAt: null, quotaScope: scope, reason: "auto_respawn_disabled" }, "no_respawn");
      return;
    }
    // Caps
    const laneRespawns = Number.isInteger(laneRt.respawns) ? laneRt.respawns : 0;
    const maxLane = Number.isInteger(policy.maxLaneRespawns) ? policy.maxLaneRespawns : DEFAULT_POLICY.maxLaneRespawns;
    const maxTotal = Number.isInteger(policy.maxTotalRespawns) ? policy.maxTotalRespawns : DEFAULT_POLICY.maxTotalRespawns;
    const crewTotal = totalRespawnsFor(crewId);
    if (laneRespawns >= maxLane || crewTotal >= maxTotal) {
      const reason = laneRespawns >= maxLane ? "max_lane_respawns" : "max_total_respawns";
      applyPatch(crewId, lane, { ...common, phase: "exhausted", nextAttemptAt: null, quotaScope: scope, reason }, reason);
      return;
    }
    // Backoff scheduling
    const backoffs = Array.isArray(policy.backoffMs) && policy.backoffMs.length ? policy.backoffMs : DEFAULT_POLICY.backoffMs;
    const step = Math.min(Math.max(0, Number.isInteger(laneRt.consecutiveRespawns) ? laneRt.consecutiveRespawns : 0), backoffs.length - 1);
    const delay = Number.isFinite(backoffs[step]) ? backoffs[step] : 5000;
    const nextMs = parseMs(laneRt.nextAttemptAt);
    if (!Number.isFinite(nextMs)) {
      applyPatch(crewId, lane, {
        ...common, phase: "exited", quotaScope: scope,
        nextAttemptAt: iso(now + delay), reason: "backoff",
      }, "backoff");
      return;
    }
    if (nextMs > now) {
      applyPatch(crewId, lane, { ...common, phase: "exited", quotaScope: scope, reason: "backoff_wait" }, "backoff_wait");
      return;
    }
    // Due: launch decided in final pass (scope gate applied there).
    applyPatch(crewId, lane, { ...common, phase: "exited", quotaScope: scope, reason: "backoff_due" }, "backoff_due");
  }

  function bodyOf(x) { return x && typeof x === "object" ? x : {}; }

  function totalRespawnsFor(crewId) {
    let total = 0;
    for (const [k, st] of laneState.entries()) {
      if (!k.startsWith(crewId + "\u0000")) continue;
      if (Number.isInteger(st.respawns) && st.respawns > 0) total += st.respawns;
    }
    return total;
  }

  // ---- Pass 1: worker classification (managed active manifests) ----------
  const poolContexts = [];
  for (const manifest of manifests) {
    if (!manifest || manifest.state !== "active") {
      // Still surface terminal manifest lanes as stopped/completed without actions.
      if (manifest && ["completed", "stopped", "failed", "needs_attention"].includes(manifest.state)) {
        const rt = runtimes[manifest.id] || null;
        for (const w of manifest.workers || []) {
          if (!w || !w.name) continue;
          const k = keyOf(manifest.id, w.name);
          const cur = rt && rt.lanes && rt.lanes[w.name] ? rt.lanes[w.name] : null;
          laneState.set(k, { ...blankLane(), ...(cur || {}) });
          const snap = snapshotFor(snapshots, manifest.id, w.name);
          const live = !!(snap && snap.alive && !snap.stale);
          if (live) continue;
          if (manifest.state === "completed") applyPatch(manifest.id, w.name, { phase: "completed", nextAttemptAt: null }, "manifest_completed");
          else if (manifest.state === "stopped") applyPatch(manifest.id, w.name, { phase: "stopped", nextAttemptAt: null }, "manifest_stopped");
          else applyPatch(manifest.id, w.name, { phase: "needs_attention", nextAttemptAt: null, reason: manifest.state }, `manifest_${manifest.state}`);
        }
      }
      continue;
    }
    const policy = effectivePolicy(manifest);
    if (!policy.managed) continue; // ad-hoc/unmanaged manifests are inert
    const rt = runtimes[manifest.id] || null;
    if (manifest.kind === "pool") {
      poolContexts.push({ manifest, rt, policy });
      // Initialize pool lane state only; the pool pass below owns pool
      // classification/queue semantics (no same-name crash respawn).
      for (const w of manifest.workers || []) {
        if (!w || !w.name) continue;
        const k = keyOf(manifest.id, w.name);
        const cur = rt && rt.lanes && rt.lanes[w.name] ? rt.lanes[w.name] : null;
        const scope = scopeKeyFor(manifest.id, w.name, w, cur);
        laneState.set(k, { ...blankLane(cur && cur.quotaScope ? cur.quotaScope : null), ...(cur || {}) });
        const st = laneState.get(k);
        if (!st.quotaScope) applyPatch(manifest.id, w.name, { quotaScope: scope }, "scope");
      }
      continue;
    }
    for (const w of manifest.workers || []) {
      if (!w || !w.name) continue;
      const desired = w.desired || (manifest.kind === "pool" ? "queued" : "running");
      if (desired === "queued" && manifest.kind === "pool") {
        const k = keyOf(manifest.id, w.name);
        const cur = rt && rt.lanes && rt.lanes[w.name] ? rt.lanes[w.name] : null;
        const scope = scopeKeyFor(manifest.id, w.name, w, cur);
        laneState.set(k, { ...blankLane(scope), ...(cur || {}) });
        const st = laneState.get(k);
        if (!st.quotaScope) applyPatch(manifest.id, w.name, { quotaScope: scope }, "scope");
        continue;
      }
      handleWorkerLane(manifest, w, rt);
    }
  }

  // ---- Pass 2: orchestrator classification --------------------------------
  const orchRuntime = input.orchestratorRuntime || null;
  const orchLaneRt = orchRuntime && orchRuntime.lanes && orchRuntime.lanes.orchestrator ? orchRuntime.lanes.orchestrator : null;
  const orchMeta = deriveOrchestratorMeta(manifests, orchRuntime);
  orchestratorDesired = orchMeta.desiredMeta;
  const orchSpec = pickOrchestratorSpec(orchMeta, orchRuntime);
  const orchPolicy = effectivePolicy(orchMeta.sourceManifest || manifests[0] || { policy: {} });
  const orchScope = scopeKeyFor("orchestrator", "orchestrator", orchSpec || {}, orchLaneRt);
  {
    const k = keyOf("orchestrator", "orchestrator");
    laneState.set(k, { ...blankLane(orchLaneRt && orchLaneRt.quotaScope ? orchLaneRt.quotaScope : null), ...(orchLaneRt || {}) });
    const snap = snapshotFor(snapshots, "orchestrator", "orchestrator");
    const laneRt = laneState.get(k);
    const desiredObj = orchMeta.desiredMeta;
    if (!desiredObj.desired) {
      // No launch. Terminal operator stop / no active crews / budget.
      if (desiredObj.reason === "budget") {
        applyPatch("orchestrator", "orchestrator", { phase: "exhausted", nextAttemptAt: null, reason: "budget" }, "orchestrator_budget");
      }
    } else {
      const aliveMatching = !!(snap && snap.alive && !snap.stale && !snap.bootMismatch && !snap.hostMismatch);
      const budget = budgetFor(snap, laneRt, orchMeta.sourceManifest || {}, null, now);
      if (budget && budget.exceeded) {
        applyPatch("orchestrator", "orchestrator", { phase: "exhausted", nextAttemptAt: null, reason: budgetReason(budget), lastError: "budget/deadline exceeded" }, "orchestrator_budget");
        if (aliveMatching) {
          actions.push({ type: "stop_lane", crewId: "orchestrator", lane: "orchestrator", name: "orchestrator", pid: laneRt.pid || snap.pid || null, reason: budgetReason(budget), hostId: laneRt.hostId || null, bootId: laneRt.bootId || null, startedAt: laneRt.startedAt || null });
        }
      } else if (TERMINAL_PHASES.has(laneRt.phase)) {
        if (aliveMatching && laneRt.phase === "needs_attention") {
          applyPatch("orchestrator", "orchestrator", { phase: "running", nextAttemptAt: null, reason: null }, "adopt");
        }
      } else if (aliveMatching) {
        applyPatch("orchestrator", "orchestrator", {
          phase: "running", pid: snap.pid ?? laneRt.pid ?? null, nextAttemptAt: null,
          quotaBlockedUntil: null, reason: null, healthySince: laneRt.healthySince || laneRt.startedAt || nowIso,
          ...(laneRt.failureClass ? { failureClass: null } : {}),
        }, laneRt.phase === "running" ? "healthy" : "adopt");
        const baseMs = parseMs(laneRt.startedAt || laneRt.healthySince);
        if (Number.isFinite(baseMs) && orchPolicy.healthyResetMs > 0 && now - baseMs >= orchPolicy.healthyResetMs) {
          const resets = {};
          if ((laneRt.consecutiveRespawns || 0) !== 0) resets.consecutiveRespawns = 0;
          if ((laneRt.consecutiveRestarts || 0) !== 0) resets.consecutiveRestarts = 0;
          if ((laneRt.quotaFailures || 0) !== 0) resets.quotaFailures = 0;
          if (laneRt.failureClass) resets.failureClass = null;
          if (Object.keys(resets).length) applyPatch("orchestrator", "orchestrator", resets, "healthy_reset");
        }
      } else {
        const unres = unresolvedFor("orchestrator", "orchestrator");
        if (unres) {
          const reqMs = parseMs(unres.requestedAt || unres.at);
          if (Number.isFinite(reqMs) && now - reqMs <= uncertainGraceMs) {
            applyPatch("orchestrator", "orchestrator", { phase: "uncertain", reason: "unresolved_intent" }, "uncertain");
          } else {
            handleOrchestratorDead(orchMeta, orchPolicy, orchScope, snap, laneRt);
          }
        } else if (laneRt.phase === "quota_blocked") {
          // Handled in launch pass.
        } else if (laneRt.phase !== "stopped" && laneRt.phase !== "completed") {
          handleOrchestratorDead(orchMeta, orchPolicy, orchScope, snap, laneRt);
        }
      }
    }
  }

  function handleOrchestratorDead(orchMeta, policy, scope, snap, laneRt) {
    const pf = snap && (snap.providerFailure || snap.classification) ? (snap.providerFailure || snap.classification) : null;
    let bypassPatch = null;
    if (pf && pf.class && policy.respectProviderLimits !== false) {
      const res = classifyQuotaFailure({
        crewId: "orchestrator", lane: "orchestrator", scope, policy,
        laneRt, failure: pf, runId: laneRt.runId || (snap && snap.runId) || null,
        pauseScope: scope, patchBase: {},
      });
      if (!res.bypass) return; // quota_blocked/needs_attention; never consumes restart cap
      bypassPatch = res.lanePatch || null;
    } else if (pf && pf.class && policy.respectProviderLimits === false) {
      bypassPatch = { failureClass: pf.class, lastError: sanitizeErr(pf.message) };
    }
    const failureClass = (pf && pf.class) || (bypassPatch && bypassPatch.failureClass) || (laneRt.attempts > 0 || laneRt.runId ? "unknown_crash" : null);
    const lastError = (pf && pf.message ? sanitizeErr(pf.message) : (bypassPatch && bypassPatch.lastError)) ||
      (laneRt.attempts > 0 ? "orchestrator exited while active crews remain" : null);
    const common = { failureClass, lastError };
    const hasLaunched = (laneRt.attempts || 0) > 0 || !!laneRt.runId || !!laneRt.pid;
    if (!hasLaunched) {
      applyPatch("orchestrator", "orchestrator", { quotaScope: scope, ...(failureClass ? common : {}) }, "initial_pending");
      return;
    }
    if (policy.autoRespawn === false) {
      applyPatch("orchestrator", "orchestrator", { ...common, phase: "exited", nextAttemptAt: null, quotaScope: scope, reason: "auto_respawn_disabled" }, "no_respawn");
      return;
    }
    const consecutive = Number.isInteger(laneRt.consecutiveRestarts)
      ? laneRt.consecutiveRestarts
      : (Number.isInteger(laneRt.consecutiveRespawns) ? laneRt.consecutiveRespawns : 0);
    const maxRestarts = Number.isInteger(policy.orchestratorMaxRestarts) ? policy.orchestratorMaxRestarts : DEFAULT_POLICY.orchestratorMaxRestarts;
    if (consecutive >= maxRestarts) {
      applyPatch("orchestrator", "orchestrator", { ...common, phase: "needs_attention", nextAttemptAt: null, quotaScope: scope, reason: "orchestrator_max_restarts" }, "orchestrator_cap");
      return;
    }
    const backoffs = Array.isArray(policy.orchestratorBackoffMs) && policy.orchestratorBackoffMs.length ? policy.orchestratorBackoffMs : DEFAULT_POLICY.orchestratorBackoffMs;
    const delay = backoffs[Math.min(Math.max(0, consecutive), backoffs.length - 1)];
    const nextMs = parseMs(laneRt.nextAttemptAt);
    if (!Number.isFinite(nextMs)) {
      applyPatch("orchestrator", "orchestrator", { ...common, phase: "exited", quotaScope: scope, nextAttemptAt: iso(now + delay), reason: "backoff" }, "orchestrator_backoff");
      return;
    }
    if (nextMs > now) {
      applyPatch("orchestrator", "orchestrator", { ...common, phase: "exited", quotaScope: scope, reason: "backoff_wait" }, "orchestrator_backoff_wait");
      return;
    }
    applyPatch("orchestrator", "orchestrator", { ...common, phase: "exited", quotaScope: scope, reason: "backoff_due" }, "orchestrator_backoff_due");
  }

  // ---- Pass 3: reschedule quota_blocked lanes against final scopes --------
  for (const manifest of manifests) {
    if (!manifest || manifest.state !== "active") continue;
    if (!manifestManaged(manifest)) continue;
    const policy = effectivePolicy(manifest);
    const rt = runtimes[manifest.id] || null;
    for (const w of manifest.workers || []) {
      if (!w || !w.name) continue;
      const st = laneKeyState(manifest.id, w.name);
      if (!st || st.phase !== "quota_blocked") continue;
      const scope = st.quotaScope || scopeKeyFor(manifest.id, w.name, w, rt && rt.lanes && rt.lanes[w.name]);
      const pause = activeScopePause(scopes, scope, now, policy.maxQuotaWaitMs);
      if (!pause) continue;
      if (pause.manual) {
        applyPatch(manifest.id, w.name, { nextAttemptAt: null }, "scope_manual_block");
        continue;
      }
      const untilMs = parseMs(pause.pausedUntil);
      if (!Number.isFinite(untilMs)) continue;
      const jitter = deterministicJitter(scope, w.name, pause.pausedUntil, policy.quotaResumeJitterMs);
      const target = iso(untilMs + jitter);
      const curMs = parseMs(st.nextAttemptAt);
      const curBlockedMs = parseMs(st.quotaBlockedUntil);
      const patch = {};
      if (!Number.isFinite(curMs) || parseMs(target) > curMs) patch.nextAttemptAt = target;
      if (!Number.isFinite(curBlockedMs) || untilMs > curBlockedMs) patch.quotaBlockedUntil = iso(untilMs);
      if (Object.keys(patch).length) applyPatch(manifest.id, w.name, patch, "pause_extended");
    }
  }
  {
    const st = laneKeyState("orchestrator", "orchestrator");
    if (st && st.phase === "quota_blocked") {
      const scope = st.quotaScope || orchScope;
      const pause = activeScopePause(scopes, scope, now, orchPolicy.maxQuotaWaitMs);
      if (pause) {
        if (pause.manual) applyPatch("orchestrator", "orchestrator", { nextAttemptAt: null }, "scope_manual_block");
        else {
          const untilMs = parseMs(pause.pausedUntil);
          if (Number.isFinite(untilMs)) {
            const patch = {};
            if (!Number.isFinite(parseMs(st.nextAttemptAt)) || untilMs > parseMs(st.nextAttemptAt)) patch.nextAttemptAt = iso(untilMs);
            const curBlockedMs = parseMs(st.quotaBlockedUntil);
            if (!Number.isFinite(curBlockedMs) || untilMs > curBlockedMs) patch.quotaBlockedUntil = iso(untilMs);
            if (Object.keys(patch).length) applyPatch("orchestrator", "orchestrator", patch, "pause_extended");
          }
        }
      }
    }
  }

  // ---- Pass 4: launch eligibility / actions using final scopes -----------
  const plannedCrewRespawns = new Map();
  const plannedLaneRespawns = new Map();

  function canConsumeRespawn(crewId, lane, policy, st) {
    const laneTotal = (Number.isInteger(st.respawns) ? st.respawns : 0) + (plannedLaneRespawns.get(keyOf(crewId, lane)) || 0);
    const crewTotal = totalRespawnsFor(crewId) + (plannedCrewRespawns.get(crewId) || 0);
    const maxLane = Number.isInteger(policy.maxLaneRespawns) ? policy.maxLaneRespawns : DEFAULT_POLICY.maxLaneRespawns;
    const maxTotal = Number.isInteger(policy.maxTotalRespawns) ? policy.maxTotalRespawns : DEFAULT_POLICY.maxTotalRespawns;
    if (laneTotal >= maxLane) {
      applyPatch(crewId, lane, { phase: "exhausted", nextAttemptAt: null, reason: "max_lane_respawns" }, "max_lane_respawns");
      return false;
    }
    if (crewTotal >= maxTotal) {
      applyPatch(crewId, lane, { phase: "exhausted", nextAttemptAt: null, reason: "max_total_respawns" }, "max_total_respawns");
      return false;
    }
    return true;
  }

  function reserveRespawn(crewId, lane, willRespawn) {
    if (!willRespawn) return;
    plannedCrewRespawns.set(crewId, (plannedCrewRespawns.get(crewId) || 0) + 1);
    plannedLaneRespawns.set(keyOf(crewId, lane), (plannedLaneRespawns.get(keyOf(crewId, lane)) || 0) + 1);
  }

  // Worker candidates
  for (const manifest of manifests) {
    if (!manifest || manifest.state !== "active") continue;
    const policy = effectivePolicy(manifest);
    if (!policy.managed) continue;
    if (manifest.kind === "pool") continue; // handled below
    const rt = runtimes[manifest.id] || null;
    for (const w of manifest.workers || []) {
      if (!w || !w.name) continue;
      const lane = w.name;
      const st = laneKeyState(manifest.id, lane);
      if (!st) continue;
      const desired = w.desired || "running";
      if (desired === "queued") continue;
      const scope = st.quotaScope || scopeKeyFor(manifest.id, lane, w, rt && rt.lanes && rt.lanes[lane]);
      const pause = activeScopePause(scopes, scope, now, policy.maxQuotaWaitMs);
      const reason = st.reason || "";
      const isQuotaBlocked = st.phase === "quota_blocked";
      const isInitial = st.phase === "pending" || (!st.runId && (st.attempts || 0) === 0 && st.phase !== "exited");
      const crashDue = st.phase === "exited" && reason === "backoff_due" && Number.isFinite(parseMs(st.nextAttemptAt)) && parseMs(st.nextAttemptAt) <= now;
      if (isQuotaBlocked) {
        if (pause) {
          if (pause.manual) applyPatch(manifest.id, lane, { nextAttemptAt: null }, "scope_manual_block");
          else {
            const untilMs = parseMs(pause.pausedUntil);
            if (Number.isFinite(untilMs)) {
              const jitter = deterministicJitter(scope, lane, pause.pausedUntil, policy.quotaResumeJitterMs);
              const target = untilMs + jitter;
              const curMs = parseMs(st.nextAttemptAt);
              const patch = {};
              if (!Number.isFinite(curMs) || target > curMs) patch.nextAttemptAt = iso(target);
              const curBlockedMs = parseMs(st.quotaBlockedUntil);
              if (!Number.isFinite(curBlockedMs) || untilMs > curBlockedMs) patch.quotaBlockedUntil = iso(untilMs);
              if (Object.keys(patch).length) applyPatch(manifest.id, lane, patch, "scope_paused_defer");
            }
          }
          continue;
        }
        const nextMs = parseMs(st.nextAttemptAt);
        if (Number.isFinite(nextMs) && nextMs > now) continue;
        // Cleared/expired pause and due: retry without consuming crash caps.
        const sessionId = st.sessionId || (snapshots && snapshots[manifest.id] && snapshots[manifest.id][lane] && snapshots[manifest.id][lane].sessionId) || null;
        const rm = resumeModeFor(w, sessionId, policy, false);
        if (!rm.mode) {
          applyPatch(manifest.id, lane, { phase: "needs_attention", nextAttemptAt: null, reason: rm.reason }, rm.reason);
          continue;
        }
        actions.push({
          type: "launch_worker", crewId: manifest.id, lane, name: lane, manifestKind: manifest.kind,
          mode: rm.mode, initial: false, quotaRetry: true, respawn: false,
          attempt: (Number.isInteger(st.attempts) ? st.attempts : 0) + 1,
          reason: "quota_pause_cleared", scope, policy,
        });
        continue;
      }
      if (isInitial) {
        if (pause) {
          deferForPause(manifest.id, lane, {}, pause, scope, policy);
          continue;
        }
        actions.push({
          type: "launch_worker", crewId: manifest.id, lane, name: lane, manifestKind: manifest.kind,
          mode: "fresh", initial: true, quotaRetry: false, respawn: false,
          attempt: (Number.isInteger(st.attempts) ? st.attempts : 0) + 1,
          reason: "initial_launch", scope, policy,
        });
        continue;
      }
      if (crashDue) {
        if (pause) {
          deferForPause(manifest.id, lane, { phase: "exited" }, pause, scope, policy);
          continue;
        }
        const sessionId = st.sessionId || (snapshots && snapshots[manifest.id] && snapshots[manifest.id][lane] && snapshots[manifest.id][lane].sessionId) || null;
        const rm = resumeModeFor(w, sessionId, policy, false);
        if (!rm.mode) {
          applyPatch(manifest.id, lane, { phase: "needs_attention", nextAttemptAt: null, reason: rm.reason }, rm.reason);
          continue;
        }
        if (!canConsumeRespawn(manifest.id, lane, policy, st)) continue;
        reserveRespawn(manifest.id, lane, true);
        actions.push({
          type: "launch_worker", crewId: manifest.id, lane, name: lane, manifestKind: manifest.kind,
          mode: rm.mode, initial: false, quotaRetry: false, respawn: true,
          attempt: (Number.isInteger(st.attempts) ? st.attempts : 0) + 1,
          reason: "crash_respawn", failureClass: st.failureClass || null, scope, policy,
        });
        continue;
      }
    }
  }

  // Pool queued launches
  for (const ctx of poolContexts) {
    const { manifest, rt, policy } = ctx;
    const size = Number.isInteger(manifest.poolSize) && manifest.poolSize > 0 ? manifest.poolSize : 1;
    const workers = manifest.workers || [];
    // Count currently live/planned running pool lanes.
    let active = 0;
    for (const w of workers) {
      if (!w || !w.name) continue;
      const st = laneKeyState(manifest.id, w.name);
      if (!st) continue;
      const desired = w.desired || "queued";
      const snap = snapshotFor(snapshots, manifest.id, w.name);
      const live = !!(snap && snap.alive && !snap.stale && !snap.bootMismatch && !snap.hostMismatch);
      if (live || st.phase === "uncertain" || st.phase === "launching") active += 1;
      // Reply => completed for oneshot pool lane
      if (live && snap && snap.reply && (w.lifetime || "oneshot") === "oneshot") {
        // handled below for dead? live completed lane still occupies until exits? Process still alive;
        // completion recorded, capacity frees on process exit.
      }
    }
    // First mark dead previously-launched pool workers exited and completed replies.
    for (const w of workers) {
      if (!w || !w.name) continue;
      const lane = w.name;
      const st = laneKeyState(manifest.id, lane);
      if (!st) continue;
      const desired = w.desired || "queued";
      const snap = snapshotFor(snapshots, manifest.id, lane);
      const aliveMatching = !!(snap && snap.alive && !snap.stale && !snap.bootMismatch && !snap.hostMismatch);
      if (desired === "stopped" || desired === "completed" || manifest.state !== "active") continue;
      if (desired === "queued" && (st.phase === "pending" || !st.runId)) continue;
      const budget = budgetFor(snap, st, manifest, w, now);
      const reply = snap && snap.reply ? snap.reply : null;
      if (reply && (w.lifetime || "oneshot") === "oneshot") {
        applyPatch(manifest.id, lane, { phase: "completed", completedAt: st.completedAt || nowIso, nextAttemptAt: null, reason: "reply" }, "completed");
        continue;
      }
      if (st.phase === "quota_blocked") {
        // Keep waiting on pause; retry quota uses same name (queue lane was already launched).
        const scope = st.quotaScope || safeScopeFor(w);
        const pause = activeScopePause(scopes, scope, now, policy.maxQuotaWaitMs);
        if (pause) {
          if (pause.manual) applyPatch(manifest.id, lane, { nextAttemptAt: null }, "scope_manual_block");
          else {
            const untilMs = parseMs(pause.pausedUntil);
            if (Number.isFinite(untilMs)) {
              const target = untilMs + deterministicJitter(scope, lane, pause.pausedUntil, policy.quotaResumeJitterMs);
              const curMs = parseMs(st.nextAttemptAt);
              if (!Number.isFinite(curMs) || target > curMs) applyPatch(manifest.id, lane, { nextAttemptAt: iso(target), quotaBlockedUntil: iso(untilMs) }, "pause_extended");
            }
          }
          continue;
        }
        const nextMs = parseMs(st.nextAttemptAt);
        if (Number.isFinite(nextMs) && nextMs > now) continue;
        const rm = resumeModeFor(w, st.sessionId, policy, false);
        if (!rm.mode) {
          applyPatch(manifest.id, lane, { phase: "needs_attention", nextAttemptAt: null, reason: rm.reason }, rm.reason);
          continue;
        }
        if (active < size) {
          active += 1;
          actions.push({ type: "launch_pool_worker", crewId: manifest.id, lane, name: lane, manifestKind: "pool", mode: rm.mode, initial: false, quotaRetry: true, respawn: false, attempt: (st.attempts || 0) + 1, reason: "quota_pause_cleared", scope, policy });
        }
        continue;
      }
      if (aliveMatching) {
        // adopt/keep running; count capacity already above (if desired running)
        if (st.phase !== "running") applyPatch(manifest.id, lane, { phase: "running", nextAttemptAt: null, reason: null }, "adopt");
        continue;
      }
      // Dead, no reply: pool lane frees capacity and is not respawned under same name.
      if (budget && budget.exceeded) {
        applyPatch(manifest.id, lane, { phase: "exhausted", nextAttemptAt: null, reason: budgetReason(budget) }, "budget");
        continue;
      }
      // Classify provider failure for dead pool worker; quota pauses still apply.
      const pf = snap && (snap.providerFailure || snap.classification) ? (snap.providerFailure || snap.classification) : null;
      if (pf && pf.class && policy.respectProviderLimits !== false && !st.failureClass) {
        const scope = st.quotaScope || safeScopeFor(w);
        const res = classifyQuotaFailure({ crewId: manifest.id, lane, scope, policy, laneRt: st, failure: pf, runId: st.runId || null, pauseScope: scope, patchBase: {} });
        if (!res.bypass) continue;
      }
      applyPatch(manifest.id, lane, {
        phase: "exited", nextAttemptAt: null, reason: "pool_worker_exited",
        failureClass: (pf && pf.class) || st.failureClass || "unknown_crash",
        lastError: (pf && pf.message ? sanitizeErr(pf.message) : st.lastError) || "pool worker exited",
      }, "pool_exited");
    }
    // Launch queued workers up to capacity, in queue order, skipping paused scopes.
    const queueOrder = [];
    const seen = new Set();
    if (Array.isArray(manifest.queue)) {
      for (const n of manifest.queue) {
        if (typeof n === "string" && !seen.has(n) && workers.some((w) => w && w.name === n)) { queueOrder.push(n); seen.add(n); }
      }
    }
    for (const w of workers) {
      if (w && w.name && !seen.has(w.name)) { queueOrder.push(w.name); seen.add(w.name); }
    }
    let launchedThisTick = 0;
    for (const name of queueOrder) {
      const w = workers.find((x) => x && x.name === name);
      if (!w) continue;
      const st = laneKeyState(manifest.id, name);
      if (!st) continue;
      const desired = w.desired || "queued";
      if (desired === "queued" && st.phase !== "pending" && st.phase !== "queued" && !!(st.runId || st.attempts)) {
        continue; // already launched before; queued flag stale until reconciler sync
      }
      if (desired !== "queued" && !(desired === "running" && (st.phase === "pending" || st.phase === "approved"))) {
        if (desired !== "queued") continue;
      }
      if (active >= size) break;
      const scope = st.quotaScope || safeScopeFor(w);
      const pause = activeScopePause(scopes, scope, now, policy.maxQuotaWaitMs);
      if (pause) {
        // Skip paused lane, keep queue order, continue to next eligible.
        if (pause.manual) applyPatch(manifest.id, name, { nextAttemptAt: null }, "scope_manual_block");
        else {
          const untilMs = parseMs(pause.pausedUntil);
          if (Number.isFinite(untilMs)) {
            const jitter = deterministicJitter(scope, name, pause.pausedUntil, policy.quotaResumeJitterMs);
            applyPatch(manifest.id, name, { nextAttemptAt: iso(untilMs + jitter) }, "scope_paused_defer");
          }
        }
        continue;
      }
      active += 1;
      launchedThisTick += 1;
      actions.push({
        type: "launch_pool_worker", crewId: manifest.id, lane: name, name, manifestKind: "pool",
        mode: "fresh", initial: true, quotaRetry: false, respawn: false,
        attempt: (Number.isInteger(st.attempts) ? st.attempts : 0) + 1,
        reason: "pool_queue", scope, policy,
      });
    }
    // Pool manifest completion when every lane is done and none waiting/active.
    const finalStates = workers.filter((w) => w && w.name).map((w) => laneKeyState(manifest.id, w.name)).filter(Boolean);
    if (workers.length > 0 && finalStates.length === workers.length && finalStates.every((st) => POOL_DONE_PHASES.has(st.phase))) {
      const anyLiveOrQuota = workers.some((w) => {
        const st = laneKeyState(manifest.id, w.name);
        return st && (st.phase === "quota_blocked" || st.phase === "uncertain" || st.phase === "needs_attention" || st.phase === "running");
      });
      if (!anyLiveOrQuota) {
        manifestUpdates.push({
          crewId: manifest.id, reason: "pool_complete",
          patch: { state: "completed", resolution: { at: nowIso, by: "supervisor", reason: "pool_complete" } },
        });
      }
    }
    void launchedThisTick;
  }

  // Orchestrator launch action (when desired and dead/initial/quota due)
  if (orchestratorDesired && orchestratorDesired.desired) {
    const st = laneKeyState("orchestrator", "orchestrator");
    if (st && !TERMINAL_PHASES.has(st.phase) && st.phase !== "running" && st.phase !== "uncertain") {
      const scope = st.quotaScope || orchScope;
      const pause = activeScopePause(scopes, scope, now, orchPolicy.maxQuotaWaitMs);
      const isQuotaBlocked = st.phase === "quota_blocked";
      const isInitial = st.phase === "pending" || (!st.runId && (st.attempts || 0) === 0 && st.phase !== "exited");
      const crashDue = st.phase === "exited" && st.reason === "backoff_due" && Number.isFinite(parseMs(st.nextAttemptAt)) && parseMs(st.nextAttemptAt) <= now;
      const sessionId = st.sessionId || (input.orchestratorSessionId || null);
      if (isQuotaBlocked) {
        if (pause) {
          if (pause.manual) applyPatch("orchestrator", "orchestrator", { nextAttemptAt: null }, "scope_manual_block");
          else {
            const untilMs = parseMs(pause.pausedUntil);
            if (Number.isFinite(untilMs) && (!Number.isFinite(parseMs(st.nextAttemptAt)) || untilMs > parseMs(st.nextAttemptAt))) {
              applyPatch("orchestrator", "orchestrator", { nextAttemptAt: iso(untilMs), quotaBlockedUntil: iso(untilMs) }, "scope_paused_defer");
            }
          }
        } else {
          const nextMs = parseMs(st.nextAttemptAt);
          if (!Number.isFinite(nextMs) || nextMs <= now) {
            const rm = resumeModeFor(orchSpec || {}, sessionId, orchPolicy, false);
            if (rm.mode) {
              orchestratorAction = {
                type: "launch_orchestrator", crewId: "orchestrator", lane: "orchestrator",
                mode: rm.mode, initial: false, quotaRetry: true, respawn: false,
                attempt: (st.attempts || 0) + 1, reason: "quota_pause_cleared", scope, policy: orchPolicy,
                sourceCrewId: orchestratorDesired.sourceCrewId || null,
              };
            } else {
              applyPatch("orchestrator", "orchestrator", { phase: "needs_attention", nextAttemptAt: null, reason: rm.reason }, rm.reason);
            }
          }
        }
      } else if (isInitial) {
        if (pause) deferForPause("orchestrator", "orchestrator", {}, pause, scope, orchPolicy);
        else orchestratorAction = {
          type: "launch_orchestrator", crewId: "orchestrator", lane: "orchestrator",
          mode: "fresh", initial: true, quotaRetry: false, respawn: false,
          attempt: (st.attempts || 0) + 1, reason: "initial_launch", scope, policy: orchPolicy,
          sourceCrewId: orchestratorDesired.sourceCrewId || null,
        };
      } else if (crashDue) {
        if (pause) deferForPause("orchestrator", "orchestrator", { phase: "exited" }, pause, scope, orchPolicy);
        else {
          const rm = resumeModeFor(orchSpec || {}, sessionId, orchPolicy, false);
          if (rm.mode) {
            orchestratorAction = {
              type: "launch_orchestrator", crewId: "orchestrator", lane: "orchestrator",
              mode: rm.mode, initial: false, quotaRetry: false, respawn: true,
              attempt: (st.attempts || 0) + 1, reason: "orchestrator_restart", scope, policy: orchPolicy,
              failureClass: st.failureClass || null,
              sourceCrewId: orchestratorDesired.sourceCrewId || null,
            };
          } else {
            applyPatch("orchestrator", "orchestrator", { phase: "needs_attention", nextAttemptAt: null, reason: rm.reason }, rm.reason);
          }
        }
      }
    }
  }

  const laneUpdates = Array.from(updates.values()).map((u) => ({
    crewId: u.crewId, lane: u.lane, patch: { ...u.patch }, reason: u.reason,
  }));
  return {
    laneUpdates,
    manifestUpdates,
    providerLimitUpdates,
    actions,
    orchestratorAction,
    orchestratorDesired,
    scopesAfter: clone(scopes),
  };
}

// Reimplement minimal desired-state selection without importing crew-store's
// non-pure helpers beyond effectivePolicy/manifestManaged.
function deriveOrchestratorMeta(manifests, orchRuntime) {
  const list = Array.isArray(manifests) ? manifests : [];
  const active = list.filter((m) => m && m.state === "active" && manifestManaged(m) && m.orchestrator && typeof m.orchestrator === "object")
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id || "").localeCompare(String(b.id || "")));
  const crewIds = active.map((m) => m.id);
  const lane = orchRuntime && orchRuntime.lanes && orchRuntime.lanes.orchestrator;
  if (orchRuntime && (orchRuntime.desired === "stopped" || orchRuntime.desiredStopped === true || (lane && lane.desired === "stopped" && lane.stoppedByOperator === true))) {
    return { desiredMeta: { desired: false, reason: "operator-stop", crewIds, sourceCrewId: null, primaryCrewId: crewIds[0] || null }, sourceManifest: active[0] || null };
  }
  if (active.length === 0) {
    return { desiredMeta: { desired: false, reason: "no-active-crews", crewIds, sourceCrewId: null, primaryCrewId: null }, sourceManifest: null };
  }
  if (lane && ((lane.phase === "exhausted" && /budget|deadline|deleted/i.test(String(lane.reason || ""))) || lane.budgetExhausted === true)) {
    return { desiredMeta: { desired: false, reason: "budget", crewIds, sourceCrewId: active[0].id, primaryCrewId: active[0].id }, sourceManifest: active[0] };
  }
  return {
    desiredMeta: { desired: true, reason: "active-crews", crewIds, sourceCrewId: active[0].id, primaryCrewId: active[0].id, spec: active[0].orchestrator },
    sourceManifest: active[0],
  };
}

function pickOrchestratorSpec(meta, orchRuntime) {
  const lane = orchRuntime && orchRuntime.lanes && orchRuntime.lanes.orchestrator;
  if (lane && lane.bootSpec && typeof lane.bootSpec === "object") return lane.bootSpec;
  if (meta && meta.desiredMeta && meta.desiredMeta.spec) return meta.desiredMeta.spec;
  if (lane) {
    const spec = {};
    for (const k of ["harness", "model", "reasoning", "auto", "budgetTokens", "budgetMinutes", "quotaScope", "allowTools", "maxTurns", "keepEnv", "allowEnv"]) {
      if (lane[k] !== undefined) spec[k] = lane[k];
    }
    if (Object.keys(spec).length) return spec;
  }
  return (meta && meta.sourceManifest && meta.sourceManifest.orchestrator) || {};
}
