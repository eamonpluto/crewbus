// Shared launch-path integration helpers (R1.5).
// Provides the provider-limit launch gate, managed lane boot wrapper,
// manifest creation helper, and stop/kill state markers.

import path from "node:path";
import { withDirLock } from "./lease.js";
import {
  resolveQuotaScope,
  withProviderLimitLock,
  scopePause,
} from "./provider-limits.js";
import {
  createManifest,
  ensureRuntime,
  updateLane,
  updateOrchestratorLane,
  setManifestState,
  loadManifests,
  writeRunIntent,
  finishRun,
} from "./crew-store.js";
import { getHostId, currentBootId, newRunId } from "./host.js";
import { appendJournal } from "./supervisor.js";

function nowIso(nowMs) {
  return new Date(nowMs).toISOString();
}

// Shared provider-limit launch gate.
// Checks the pause store under the per-scope lock before any run intent is written.
// One-shot bypass (`ignoreLimitPause: true`) is strictly limited to local operators.
export async function checkProviderLimitGate(d, spec = {}, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const scope = spec.quotaScope || resolveQuotaScope(spec);
  const isLocal = Boolean(opts.isLocalOperator);
  const wantBypass = Boolean(opts.ignoreLimitPause);

  if (wantBypass && !isLocal) {
    return {
      allowed: false,
      scope,
      pause: null,
      bypassed: false,
      reason: "ignore-limit-pause is local-operator-only and rejected for remote/orchestrator callers",
    };
  }

  return await withProviderLimitLock(d, scope, async () => {
    const pause = scopePause(d, scope, now);
    if (!pause) {
      return { allowed: true, scope, pause: null, bypassed: false, reason: null };
    }
    if (wantBypass && isLocal) {
      appendJournal(d, {
        at: nowIso(now),
        type: "provider_limit_bypassed",
        scope,
        reason: "local_operator_ignore_limit_pause",
        ok: true,
      });
      return {
        allowed: true,
        scope,
        pause,
        bypassed: true,
        reason: `bypassed active pause for scope "${scope}" (pause remains active)`,
      };
    }
    const until = pause.resetAt || pause.nextProbeAt || null;
    const reason = pause.state === "manual_block"
      ? `scope "${scope}" is manually blocked${pause.reason ? ` (${pause.reason})` : ""}`
      : `scope "${scope}" is paused${until ? ` until ${until}` : ""}`;
    return {
      allowed: false,
      scope,
      pause,
      bypassed: false,
      reason: `${reason}; inspect with "crewbus supervisor limits" or clear with "crewbus supervisor clear-limit --scope ${scope}"`,
    };
  });
}

// Shared managed lane boot wrapper.
// Enforces the provider-limit gate, holds the per-lane dir lock, writes run intent
// with quotaScope/logPath, runs `runFn`, and records result + runtime updates.
export async function bootManagedLane(d, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const crewId = opts.crewId || (opts.manifest && opts.manifest.id) || null;
  const lane = opts.lane || "worker";
  const spec = opts.spec || {};
  const kind = opts.kind || "worker";
  const scope = spec.quotaScope || resolveQuotaScope(spec);
  const lockScope = kind === "orchestrator" ? "orchestrator" : `lane:${crewId || "adhoc"}:${lane}`;

  const gate = await checkProviderLimitGate(d, { ...spec, quotaScope: scope }, {
    now,
    ignoreLimitPause: Boolean(opts.ignoreLimitPause),
    isLocalOperator: Boolean(opts.isLocalOperator),
  });
  if (!gate.allowed) {
    return { ok: false, refused: true, scope: gate.scope, reason: gate.reason, pause: gate.pause };
  }

  return await withDirLock(d, lockScope, async () => {
    const runId = newRunId();
    const hostId = getHostId();
    const bootId = currentBootId();
    const logPath = opts.logPath || path.join(d, "logs", `${lane}.log`);

    writeRunIntent(d, {
      runId,
      kind,
      crewId,
      lane,
      hostId,
      bootId,
      quotaScope: scope,
      logPath,
      phase: "intent",
      createdAt: nowIso(now),
    });

    let res;
    try {
      res = typeof opts.runFn === "function"
        ? await opts.runFn({ runId, hostId, bootId, quotaScope: scope, logPath, bypassed: gate.bypassed })
        : { ok: false, error: "runFn not provided" };
    } catch (err) {
      res = { ok: false, error: err && err.message ? err.message : String(err) };
    }

    if (res && res.ok) {
      finishRun(d, runId, {
        phase: "spawned",
        pid: res.pid || null,
        hostId,
        bootId,
        sessionId: res.sessionId || null,
        finishedAt: nowIso(now),
      });
      if (kind === "orchestrator") {
        updateOrchestratorLane(d, {
          phase: "running",
          pid: res.pid || null,
          hostId,
          bootId,
          lastRunId: runId,
          logPath: res.logPath || logPath,
          lastError: null,
        });
      } else if (crewId) {
        updateLane(d, crewId, lane, {
          phase: "running",
          pid: res.pid || null,
          hostId,
          bootId,
          lastRunId: runId,
          logPath: res.logPath || logPath,
          quotaScope: scope,
          sessionId: res.sessionId || null,
          lastError: null,
        });
      }
      return { ok: true, runId, scope, pid: res.pid || null, bypassed: gate.bypassed };
    }

    const errMsg = (res && res.error) || "boot failed";
    finishRun(d, runId, { phase: "failed", error: errMsg, finishedAt: nowIso(now) });
    return { ok: false, runId, scope, error: errMsg, bypassed: gate.bypassed };
  });
}

// Create a normalized manifest for spawn/launch/revive paths.
export function recordSpawnManifest(d, opts = {}) {
  const m = createManifest(d, {
    id: opts.id,
    kind: opts.kind || "crew",
    managed: opts.managed !== undefined ? Boolean(opts.managed) : true,
    state: opts.state || "active",
    subject: opts.subject || null,
    mission: opts.mission || null,
    orchestrator: opts.orchestrator || null,
    workers: Array.isArray(opts.workers) ? opts.workers.map((w) => ({
      ...w,
      quotaScope: w.quotaScope || resolveQuotaScope(w),
    })) : [],
    policy: opts.policy || undefined,
  });
  ensureRuntime(d, m);
  return m;
}

// Mark affected lanes/crews stopped for spawn-kill / stop operations.
export function markStoppedForKill(d, opts = {}) {
  const reason = opts.reason || "operator_kill";
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const updated = [];

  if (opts.orchestrator) {
    updateOrchestratorLane(d, {
      phase: "stopped",
      desiredStopped: true,
      stoppedAt: nowIso(now),
      pid: null,
    });
    appendJournal(d, { at: nowIso(now), type: "orchestrator_stopped", reason, ok: true });
    updated.push({ kind: "orchestrator", state: "stopped" });
  }

  if (opts.all) {
    const { manifests } = loadManifests(d);
    for (const m of manifests || []) {
      if (m.state === "active") {
        setManifestState(d, m.id, "stopped", { reason });
        updated.push({ kind: "crew", crewId: m.id, state: "stopped" });
      }
    }
    return updated;
  }

  if (opts.crewId && opts.lane) {
    updateLane(d, opts.crewId, opts.lane, { phase: "stopped", pid: null, lastError: null });
    updated.push({ kind: "lane", crewId: opts.crewId, lane: opts.lane, state: "stopped" });
  } else if (opts.crewId) {
    setManifestState(d, opts.crewId, "stopped", { reason });
    updated.push({ kind: "crew", crewId: opts.crewId, state: "stopped" });
  }

  return updated;
}
