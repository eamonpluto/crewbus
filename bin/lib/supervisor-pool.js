// Supervisor pool manifest & scheduling helpers (R1.6).
// Keeps pool manifests in sync with pool-state, supports delegating to a live
// supervisor leader, and schedules ordered pool queues while skipping paused
// quota scopes without reordering.

import { leaseIsLive } from "./lease.js";
import { resolveQuotaScope, isScopePaused } from "./provider-limits.js";
import {
  createManifest,
  ensureRuntime,
  updateManifest,
  resolveManifest,
  readManifest,
} from "./crew-store.js";

// Check whether a live supervisor leader exists for this board.
export function shouldDelegatePoolToSupervisor(d, opts = {}) {
  return Boolean(leaseIsLive(d, { now: opts.now }));
}

// Create a durable `kind: "pool"` manifest mirroring legacy pool-state fields.
export function createPoolManifest(d, opts = {}) {
  const queue = Array.isArray(opts.queue) ? opts.queue.map((item) => ({
    ...item,
    quotaScope: item.quotaScope || resolveQuotaScope(item),
  })) : [];
  const poolSize = Number.isInteger(opts.poolSize) && opts.poolSize > 0 ? opts.poolSize : 1;
  const poolId = opts.poolId || opts.id || `pool-${Date.now().toString(36)}`;

  const m = createManifest(d, {
    id: poolId,
    kind: "pool",
    managed: true,
    state: "active",
    subject: opts.subject || `pool ${poolId}`,
    workers: queue.map((item) => ({
      name: item.name,
      harness: item.harness || "claude",
      model: item.model || null,
      quotaScope: item.quotaScope,
      desired: "queued",
    })),
    pool: {
      poolId,
      poolSize,
      queue: queue.map((item) => item.name),
      idByName: opts.idByName || {},
    },
    policy: opts.policy || undefined,
  });
  ensureRuntime(d, m);
  return m;
}

// Select the next queued pool lanes to launch up to `poolSize`, skipping any
// lane whose resolved quotaScope is currently paused WITHOUT reordering the queue.
export function selectNextPoolLanes(d, manifest, runtime, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  if (!manifest || manifest.kind !== "pool") return { toLaunch: [], skippedPaused: [], allDone: true };
  const poolSize = (manifest.pool && manifest.pool.poolSize) || 1;
  const lanes = (runtime && runtime.lanes) || {};
  const workers = Array.isArray(manifest.workers) ? manifest.workers : [];
  const order = (manifest.pool && Array.isArray(manifest.pool.queue))
    ? manifest.pool.queue
    : workers.map((w) => w.name);

  let running = 0;
  let unfinished = 0;
  const toLaunch = [];
  const skippedPaused = [];

  for (const name of order) {
    const w = workers.find((x) => x && x.name === name);
    if (!w) continue;
    const rt = lanes[name] || {};
    const phase = rt.phase || "queued";
    if (phase === "completed" || phase === "stopped") continue;
    unfinished++;
    if (phase === "running") {
      running++;
      continue;
    }
    if (phase === "needs_attention") continue;
    const scope = rt.quotaScope || w.quotaScope || resolveQuotaScope(w);
    if (isScopePaused(d, scope, now)) {
      skippedPaused.push({ lane: name, scope });
      continue;
    }
    if (running + toLaunch.length < poolSize) {
      toLaunch.push({ lane: name, spec: w, scope });
    }
  }

  return {
    toLaunch,
    skippedPaused,
    running,
    allDone: unfinished === 0,
  };
}

// Mark a pool manifest completed once all queued lanes are terminal.
export function completePoolIfDone(d, poolId, opts = {}) {
  const loaded = readManifest(d, poolId);
  const m = loaded && loaded.manifest ? loaded.manifest : loaded;
  if (!m || m.state !== "active") return null;
  const finishedAt = opts.at || new Date().toISOString();
  updateManifest(d, poolId, (doc) => {
    doc.pool = { ...(doc.pool || {}), finishedAt };
  });
  return resolveManifest(d, poolId, {
    by: opts.by || "supervisor",
    summary: opts.summary || "pool completed",
    at: finishedAt,
  });
}
