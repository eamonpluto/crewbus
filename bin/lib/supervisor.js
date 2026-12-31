// Deterministic supervisor reconciler (R1.3).
// Drives worker, orchestrator, and pool lifecycles from durable manifests,
// runtime state, run intents, and shared provider-limit pauses.

import fs from "node:fs";
import path from "node:path";
import {
  JOURNAL_MAX_BYTES,
  JOURNAL_KEEP_BYTES,
  UNCERTAIN_GRACE_MS,
  SUPERVISOR_CONTRACT_VERSION,
} from "./supervisor-constants.js";
import {
  loadManifests,
  readRuntime,
  readOrchestratorRuntime,
  updateManifest,
  updateLane,
  updateOrchestratorLane,
  ensureRuntime,
  ensureOrchestratorRuntime,
  getUnresolvedRunIntents,
  writeRunIntent,
  finishRun,
  readRun,
  supervisorJournalPath,
  supervisorServicePath,
  deriveOrchestratorDesired,
  orchestratorBudgetExhausted,
  activeManagedManifests,
} from "./crew-store.js";
import {
  assertLeaseOwner,
  readLease,
  leaseIsLive,
  withDirLock,
} from "./lease.js";
import {
  laneObservation,
  killLaneProcess,
} from "./process.js";
import {
  classifyProviderFailure,
  extractTailAfterMarker,
} from "./provider-errors.js";
import {
  readProviderLimits,
  mergeProviderLimitFailure,
  isScopePaused,
  scopePause,
  clearProviderLimit,
  listProviderLimits,
  resolveQuotaScope,
  blockedLanesForScope,
} from "./provider-limits.js";
import { getHostId, currentBootId, newRunId } from "./host.js";
import { planReconcile } from "./supervisor-plan.js";
import {
  buildOrchestratorRehydrationPrompt,
  buildOrchestratorCatchupBrief,
  buildWorkerRehydrationPrompt,
} from "./supervisor-prompts.js";

function nowIso(nowMs) {
  return new Date(nowMs).toISOString();
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readTailBytes(filePath, maxBytes = 64 * 1024) {
  if (!filePath) return "";
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return "";
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const len = st.size - start;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

// Keep journal bounded without deleting recent history.
export function rotateJournalIfNeeded(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (st.size <= JOURNAL_MAX_BYTES) return false;
    const fd = fs.openSync(filePath, "r");
    let tail;
    try {
      const len = Math.min(st.size, JOURNAL_KEEP_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      tail = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const nl = tail.indexOf("\n");
    const trimmed = nl >= 0 ? tail.slice(nl + 1) : tail;
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, trimmed, "utf8");
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    return false;
  }
}

// Append a sanitized supervisor journal event (no secrets, env values, or raw provider logs).
export function appendJournal(d, event = {}) {
  const filePath = supervisorJournalPath(d);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  rotateJournalIfNeeded(filePath);
  const rec = {
    at: event.at || new Date().toISOString(),
    type: String(event.type || "event"),
    crewId: event.crewId || null,
    lane: event.lane || null,
    runId: event.runId || null,
    action: event.action || null,
    phase: event.phase || null,
    reason: event.reason ? String(event.reason).slice(0, 240) : null,
    scope: event.scope || null,
    pid: Number.isInteger(event.pid) ? event.pid : null,
    ok: typeof event.ok === "boolean" ? event.ok : null,
    by: "supervisor",
  };
  fs.appendFileSync(filePath, JSON.stringify(rec) + "\n", "utf8");
  return rec;
}

function checkLease(d, leaseOwner) {
  if (!leaseOwner) return true;
  try {
    assertLeaseOwner(d, leaseOwner);
    return true;
  } catch {
    return false;
  }
}

function manifestLanes(manifest) {
  const out = [];
  if (!manifest) return out;
  if (Array.isArray(manifest.workers)) {
    for (const w of manifest.workers) {
      if (w && w.name) out.push({ name: w.name, spec: w });
    }
  }
  return out;
}

function asBoardDirs(d) { return typeof d === "string" ? { root: d, workerSessions: path.join(d, "worker-sessions"), agents: path.join(d, "agents") } : d; }
function observeBoardLanes(d, manifests, runtimes, nowMs) {
  const bd = asBoardDirs(d);
  const snapshots = {};
  for (const m of manifests) {
    const rt = runtimes[m.id] || { lanes: {} };
    snapshots[m.id] = snapshots[m.id] || {};
    for (const { name } of manifestLanes(m)) {
      const laneRt = (rt.lanes && rt.lanes[name]) || {};
      snapshots[m.id][name] = laneObservation(bd, m, name, laneRt, nowMs);
    }
  }
  const orchRt = runtimes.__orchestrator__ || {};
  snapshots.__orchestrator__ = orchRt && orchRt.pid ? laneObservation(bd, { id: "__orchestrator__", kind: "orchestrator" }, "orchestrator", orchRt, nowMs) : { live: false, pid: null };
  return snapshots;
}

// Classify dead unreplied lanes via their exact recorded run log and merge
// provider-limit pauses under per-scope lock before planning.
function classifyDeadLaneLogs(d, manifests, runtimes, snapshots, nowMs, warnings) {
  const updates = [];
  for (const m of manifests) {
    const rt = runtimes[m.id] || { lanes: {} };
    for (const { name, spec } of manifestLanes(m)) {
      const obs = (snapshots[m.id] && snapshots[m.id][name]) || {};
      if (obs.live) continue; // never classify a live lane
      const laneRt = (rt.lanes && rt.lanes[name]) || {};
      if (!laneRt.lastRunId) continue;
      if (laneRt.phase === "completed" || laneRt.phase === "stopped" || laneRt.phase === "needs_attention") continue;
      if (laneRt.lastClassifiedRunId === laneRt.lastRunId) continue;
      const run = readRun(d, laneRt.lastRunId);
      const logPath = (run && run.logPath) || laneRt.logPath || null;
      if (!logPath) continue;
      const rawTail = readTailBytes(logPath);
      if (!rawTail) continue;
      const afterMarker = extractTailAfterMarker(rawTail, laneRt.runMarker || (run && run.runMarker));
      const scope = (run && run.quotaScope) || laneRt.quotaScope || resolveQuotaScope(spec || {});
      const classified = classifyProviderFailure({
        text: afterMarker || rawTail,
        harness: spec && spec.harness,
        model: spec && spec.model,
        now: nowMs,
      });
      if (!classified || classified.class === "none" || classified.class === "unknown") continue;
      try {
        mergeProviderLimitFailure(d, {
          scope,
          class: classified.class,
          resetAt: classified.resetAt || null,
          resetSource: classified.resetSource || "opaque",
          message: classified.message || null,
          at: nowIso(nowMs),
        }, { now: nowMs });
        updates.push({ crewId: m.id, lane: name, scope, class: classified.class, resetAt: classified.resetAt || null });
        appendJournal(d, {
          at: nowIso(nowMs),
          type: "provider_failure_classified",
          crewId: m.id,
          lane: name,
          runId: laneRt.lastRunId,
          scope,
          reason: classified.class,
          ok: true,
        });
      } catch (err) {
        warnings.push(`provider-limit merge failed for ${m.id}/${name}: ${err && err.message ? err.message : String(err)}`);
      }
      updateLane(d, m.id, name, { lastClassifiedRunId: laneRt.lastRunId });
    }
  }
  return updates;
}

function defaultBootResultError(msg) {
  return { ok: false, error: String(msg || "boot handler not configured") };
}

async function executeWorkerAction(d, action, ctx, result) {
  const { crewId, lane, type } = action;
  const lockScope = `lane:${crewId}:${lane}`;
  await withDirLock(d, lockScope, async () => {
    if (!checkLease(d, ctx.leaseOwner)) {
      result.leaseLost = true;
      return;
    }
    const manifests = loadManifests(d).manifests;
    const manifest = manifests.find((m) => m.id === crewId);
    if (!manifest) return;
    const workerSpec = manifestLanes(manifest).find((l) => l.name === lane)?.spec || {};
    const rt = (readRuntime(d, crewId) && readRuntime(d, crewId).runtime) || ensureRuntime(d, manifest);
    const laneRt = (rt.lanes && rt.lanes[lane]) || {};
    const obs = laneObservation(asBoardDirs(d), manifest, lane, laneRt, ctx.now);
    if (obs.live) {
      // Live matching process already exists — adopt without duplicate spawn.
      updateLane(d, crewId, lane, {
        phase: "running",
        pid: obs.pid || laneRt.pid || null,
        lastSeenAt: nowIso(ctx.now),
      });
      result.actions.push({ type: "adopt", crewId, lane, pid: obs.pid || null, ok: true });
      return;
    }
    const scope = action.quotaScope || laneRt.quotaScope || resolveQuotaScope(workerSpec);
    if (isScopePaused(d, scope, ctx.now)) {
      const pause = scopePause(d, scope, ctx.now);
      updateLane(d, crewId, lane, {
        phase: "quota_blocked",
        quotaScope: scope,
        quotaBlockedUntil: (pause && pause.resetAt) || (pause && pause.nextProbeAt) || null,
      });
      appendJournal(d, {
        at: nowIso(ctx.now),
        type: "worker_spawn_deferred_quota",
        crewId,
        lane,
        scope,
        reason: "scope_paused",
        ok: true,
      });
      result.actions.push({ type: "defer_quota", crewId, lane, scope, ok: true });
      return;
    }

    const runId = newRunId();
    const hostId = getHostId();
    const bootId = currentBootId();
    const logPath = action.logPath || path.join(d, "logs", `${lane}.log`);
    writeRunIntent(d, {
      runId,
      kind: type === "start_pool_worker" ? "pool-worker" : "worker",
      crewId,
      lane,
      hostId,
      bootId,
      quotaScope: scope,
      logPath,
      phase: "intent",
      createdAt: nowIso(ctx.now),
    });

    const bootFn = typeof ctx.bootWorker === "function" ? ctx.bootWorker : null;
    if (!bootFn) {
      const err = defaultBootResultError("bootWorker not configured");
      finishRun(d, runId, { phase: "failed", error: err.error, finishedAt: nowIso(ctx.now) });
      appendJournal(d, { at: nowIso(ctx.now), type: "worker_boot_skipped", crewId, lane, runId, reason: err.error, ok: false });
      result.actions.push({ type, crewId, lane, runId, ok: false, error: err.error });
      return;
    }

    let bootRes;
    try {
      const prompt = buildWorkerRehydrationPrompt({
        manifest,
        worker: workerSpec,
        checkpoints: action.checkpoints || [],
        root: d,
      });
      bootRes = await bootFn({
        d,
        manifest,
        worker: workerSpec,
        lane,
        runId,
        logPath,
        quotaScope: scope,
        resume: type === "respawn_worker" && Boolean(laneRt.sessionId),
        sessionId: laneRt.sessionId || null,
        prompt,
        action,
      });
    } catch (err) {
      bootRes = { ok: false, error: err && err.message ? err.message : String(err) };
    }

    if (bootRes && bootRes.ok) {
      finishRun(d, runId, {
        phase: "spawned",
        pid: bootRes.pid || null,
        hostId,
        bootId,
        sessionId: bootRes.sessionId || laneRt.sessionId || null,
        finishedAt: nowIso(ctx.now),
      });
      updateLane(d, crewId, lane, {
        phase: "running",
        pid: bootRes.pid || null,
        hostId,
        bootId,
        lastRunId: runId,
        logPath: bootRes.logPath || logPath,
        runMarker: bootRes.runMarker || null,
        quotaScope: scope,
        sessionId: bootRes.sessionId || laneRt.sessionId || null,
        attempts: (laneRt.attempts || 0) + 1,
        lastAttemptAt: nowIso(ctx.now),
        nextAttemptAt: null,
        lastError: null,
      });
      appendJournal(d, {
        at: nowIso(ctx.now),
        type: "worker_spawned",
        crewId,
        lane,
        runId,
        action: type,
        pid: bootRes.pid || null,
        scope,
        ok: true,
      });
      result.actions.push({ type, crewId, lane, runId, pid: bootRes.pid || null, ok: true });
    } else {
      const errMsg = (bootRes && bootRes.error) || "boot failed";
      finishRun(d, runId, { phase: "failed", error: errMsg, finishedAt: nowIso(ctx.now) });
      updateLane(d, crewId, lane, {
        phase: "backoff",
        lastRunId: runId,
        attempts: (laneRt.attempts || 0) + 1,
        lastAttemptAt: nowIso(ctx.now),
        lastError: String(errMsg).slice(0, 240),
      });
      appendJournal(d, {
        at: nowIso(ctx.now),
        type: "worker_boot_failed",
        crewId,
        lane,
        runId,
        action: type,
        scope,
        reason: errMsg,
        ok: false,
      });
      result.actions.push({ type, crewId, lane, runId, ok: false, error: errMsg });
    }
  });
}

async function executeOrchestratorAction(d, action, ctx, result) {
  await withDirLock(d, "orchestrator", async () => {
    if (!checkLease(d, ctx.leaseOwner)) {
      result.leaseLost = true;
      return;
    }
    const orchRt = readOrchestratorRuntime(d) || ensureOrchestratorRuntime(d);
    if (action.type === "stop_orchestrator") {
      if (orchRt.pid) {
        await killLaneProcess(orchRt.pid);
      }
      updateOrchestratorLane(d, { phase: "stopped", pid: null, stoppedAt: nowIso(ctx.now) });
      appendJournal(d, { at: nowIso(ctx.now), type: "orchestrator_stopped", reason: action.reason || "desired_false", ok: true });
      result.actions.push({ type: "stop_orchestrator", ok: true });
      return;
    }

    const manifests = loadManifests(d).manifests;
    const activeCrews = activeManagedManifests(manifests);
    const runId = newRunId();
    const hostId = getHostId();
    const bootId = currentBootId();
    const limits = listProviderLimits(d, { now: ctx.now });

    const bootFn = typeof ctx.bootOrchestrator === "function" ? ctx.bootOrchestrator : null;
    if (!bootFn) {
      const err = defaultBootResultError("bootOrchestrator not configured");
      appendJournal(d, { at: nowIso(ctx.now), type: "orchestrator_boot_skipped", runId, reason: err.error, ok: false });
      result.actions.push({ type: action.type, runId, ok: false, error: err.error });
      return;
    }

    const resume = action.type === "respawn_orchestrator" && Boolean(orchRt.sessionId);
    const prompt = resume
      ? buildOrchestratorCatchupBrief({
          crews: activeCrews,
          lanes: [],
          providerLimits: limits,
          root: d,
          cwd: ctx.cwd || process.cwd(),
          supervisorActive: true,
        })
      : buildOrchestratorRehydrationPrompt({
          crews: activeCrews,
          lanes: [],
          pendingApprovals: [],
          providerLimits: limits,
          root: d,
          cwd: ctx.cwd || process.cwd(),
          supervisorActive: true,
        });

    writeRunIntent(d, {
      runId,
      kind: "orchestrator",
      crewId: null,
      lane: "orchestrator",
      hostId,
      bootId,
      logPath: path.join(d, "logs", "orchestrator.log"),
      phase: "intent",
      createdAt: nowIso(ctx.now),
    });

    let bootRes;
    try {
      bootRes = await bootFn({
        d,
        runId,
        resume,
        sessionId: orchRt.sessionId || null,
        prompt,
        action,
      });
    } catch (err) {
      bootRes = { ok: false, error: err && err.message ? err.message : String(err) };
    }

    if (bootRes && bootRes.ok) {
      finishRun(d, runId, { phase: "spawned", pid: bootRes.pid || null, hostId, bootId, finishedAt: nowIso(ctx.now) });
      updateOrchestratorLane(d, {
        phase: "running",
        pid: bootRes.pid || null,
        hostId,
        bootId,
        lastRunId: runId,
        sessionId: bootRes.sessionId || orchRt.sessionId || null,
        attempts: (orchRt.attempts || 0) + 1,
        lastAttemptAt: nowIso(ctx.now),
        lastError: null,
      });
      appendJournal(d, { at: nowIso(ctx.now), type: "orchestrator_spawned", runId, pid: bootRes.pid || null, ok: true });
      result.actions.push({ type: action.type, runId, pid: bootRes.pid || null, ok: true });
    } else {
      const errMsg = (bootRes && bootRes.error) || "orchestrator boot failed";
      finishRun(d, runId, { phase: "failed", error: errMsg, finishedAt: nowIso(ctx.now) });
      updateOrchestratorLane(d, {
        phase: "backoff",
        lastRunId: runId,
        attempts: (orchRt.attempts || 0) + 1,
        lastAttemptAt: nowIso(ctx.now),
        lastError: String(errMsg).slice(0, 240),
      });
      appendJournal(d, { at: nowIso(ctx.now), type: "orchestrator_boot_failed", runId, reason: errMsg, ok: false });
      result.actions.push({ type: action.type, runId, ok: false, error: errMsg });
    }
  });
}

// Run one deterministic reconciliation pass.
export async function reconcileOnce(d, ctx = {}) {
  const now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const leaseOwner = ctx.leaseOwner || null;
  const warnings = [];
  const result = {
    ok: true,
    at: nowIso(now),
    leaseLost: false,
    warnings,
    classified: [],
    actions: [],
    plan: null,
  };

  if (!checkLease(d, leaseOwner)) {
    result.ok = false;
    result.leaseLost = true;
    return result;
  }

  const loaded = loadManifests(d, { onWarning: (m) => warnings.push(m) });
  if (Array.isArray(loaded.warnings)) for (const w of loaded.warnings) if (!warnings.includes(w)) warnings.push(w);
  const manifests = loaded.manifests || [];
  const runtimes = {};
  for (const m of manifests) {
    runtimes[m.id] = (readRuntime(d, m.id) && readRuntime(d, m.id).runtime) || ensureRuntime(d, m);
  }
  runtimes.__orchestrator__ = readOrchestratorRuntime(d) || ensureOrchestratorRuntime(d);

  const unresolvedRuns = getUnresolvedRunIntents(d);
  const snapshots = observeBoardLanes(d, manifests, runtimes, now);

  // Classify newly dead unreplied lanes before planning so pauses are respected immediately.
  result.classified = classifyDeadLaneLogs(d, manifests, runtimes, snapshots, now, warnings);

  const providerLimits = readProviderLimits(d);
  const plan = planReconcile({
    now,
    manifests,
    runtimes,
    laneSnapshots: snapshots,
    providerLimits,
    unresolvedRuns,
    uncertainGraceMs: ctx.uncertainGraceMs ?? UNCERTAIN_GRACE_MS,
  });
  result.plan = plan;

  if (!checkLease(d, leaseOwner)) {
    result.ok = false;
    result.leaseLost = true;
    return result;
  }

  // Apply planned lane runtime updates.
  for (const u of plan.laneUpdates || []) {
    if (!checkLease(d, leaseOwner)) {
      result.ok = false;
      result.leaseLost = true;
      return result;
    }
    if (u.crewId && u.lane) {
      updateLane(d, u.crewId, u.lane, u.patch);
    }
  }

  // Apply planned manifest updates.
  for (const mu of plan.manifestUpdates || []) {
    if (!checkLease(d, leaseOwner)) {
      result.ok = false;
      result.leaseLost = true;
      return result;
    }
    if (mu.crewId && mu.patch) {
      updateManifest(d, mu.crewId, (doc) => Object.assign(doc, mu.patch));
    }
  }

  // Execute planned actions with lease re-check before each.
  const execCtx = { ...ctx, now, leaseOwner };
  for (const action of plan.actions || []) {
    if (!checkLease(d, leaseOwner)) {
      result.ok = false;
      result.leaseLost = true;
      return result;
    }
    if (action.type === "spawn_worker" || action.type === "respawn_worker" || action.type === "start_pool_worker") {
      await executeWorkerAction(d, action, execCtx, result);
    } else if (action.type === "stop_lane" || action.type === "kill_lane") {
      if (action.pid) await killLaneProcess(action.pid);
      if (action.crewId && action.lane) {
        updateLane(d, action.crewId, action.lane, { phase: "stopped", pid: null });
      }
      appendJournal(d, { at: nowIso(now), type: "lane_stopped", crewId: action.crewId, lane: action.lane, reason: action.reason || "stop", ok: true });
      result.actions.push({ type: action.type, crewId: action.crewId, lane: action.lane, ok: true });
    } else if (action.type === "resolve_run_intent" && action.runId) {
      finishRun(d, action.runId, { phase: action.phase || "uncertain", finishedAt: nowIso(now) });
      result.actions.push({ type: action.type, runId: action.runId, ok: true });
    }
    if (result.leaseLost) {
      result.ok = false;
      return result;
    }
  }

  if (plan.orchestratorAction && checkLease(d, leaseOwner)) {
    await executeOrchestratorAction(d, plan.orchestratorAction, execCtx, result);
    if (result.leaseLost) {
      result.ok = false;
      return result;
    }
  }

  return result;
}

// Clear a provider limit scope and reset non-terminal lanes blocked by it
// without re-arming terminal needs_attention lanes.
export function clearLimitAndUnblock(d, scope, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const reason = opts.reason || "operator_clear";
  const cleared = clearProviderLimit(d, scope, { reason, now });
  const manifests = loadManifests(d).manifests || [];
  const runtimes = {};
  for (const m of manifests) {
    runtimes[m.id] = (readRuntime(d, m.id) && readRuntime(d, m.id).runtime) || { lanes: {} };
  }
  const blocked = blockedLanesForScope(manifests, Object.values(runtimes), scope, now);
  const unblocked = [];
  for (const b of blocked) {
    if (!b || !b.crewId || !b.lane) continue;
    const rt = runtimes[b.crewId];
    const laneRt = (rt && rt.lanes && rt.lanes[b.lane]) || {};
    if (laneRt.phase === "needs_attention" || laneRt.phase === "completed" || laneRt.phase === "stopped") {
      continue;
    }
    updateLane(d, b.crewId, b.lane, {
      quotaFailures: 0,
      quotaBlockedUntil: null,
      nextAttemptAt: null,
      phase: "queued",
    });
    unblocked.push({ crewId: b.crewId, lane: b.lane });
  }
  appendJournal(d, {
    at: nowIso(now),
    type: "provider_limit_cleared",
    scope,
    reason,
    ok: true,
  });
  return { ok: true, scope, reason, cleared, unblocked };
}

// Read-only status snapshot for `crewbus supervisor status [--json]`.
export function writeStatus(d, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const warnings = [];
  const loaded = loadManifests(d, { onWarning: (m) => warnings.push(m) });
  if (Array.isArray(loaded.warnings)) for (const w of loaded.warnings) if (!warnings.includes(w)) warnings.push(w);
  const manifests = loaded.manifests || [];
  const lease = readLease(d);
  const liveLease = leaseIsLive(d, { now });
  const orchRt = readOrchestratorRuntime(d) || {};
  const service = safeReadJson(supervisorServicePath(d));
  const limits = listProviderLimits(d, { now });

  const crews = manifests.map((m) => {
    const rt = (readRuntime(d, m.id) && readRuntime(d, m.id).runtime) || { lanes: {} };
    const lanes = manifestLanes(m).map(({ name, spec }) => {
      const lrt = (rt.lanes && rt.lanes[name]) || {};
      return {
        lane: name,
        phase: lrt.phase || "unknown",
        pid: lrt.pid || null,
        attempts: lrt.attempts || 0,
        quotaScope: lrt.quotaScope || resolveQuotaScope(spec || {}),
        quotaFailures: lrt.quotaFailures || 0,
        quotaBlockedUntil: lrt.quotaBlockedUntil || null,
        nextAttemptAt: lrt.nextAttemptAt || null,
        lastError: lrt.lastError || null,
      };
    });
    return {
      id: m.id,
      state: m.state,
      kind: m.kind,
      managed: Boolean(m.managed),
      subject: m.subject || null,
      lanes,
    };
  });

  const orchDesired = deriveOrchestratorDesired({ manifests, orchestratorRuntime: orchRt, now });
  return {
    version: SUPERVISOR_CONTRACT_VERSION,
    at: nowIso(now),
    board: d,
    lease: {
      live: liveLease,
      owner: lease || null,
    },
    orchestrator: {
      desired: orchDesired.desired,
      reason: orchDesired.reason,
      budgetExhausted: orchestratorBudgetExhausted(orchRt),
      phase: orchRt.phase || "unknown",
      pid: orchRt.pid || null,
      attempts: orchRt.attempts || 0,
      lastError: orchRt.lastError || null,
    },
    service: service || { installed: false },
    providerLimits: limits,
    crews,
    warnings,
  };
}
