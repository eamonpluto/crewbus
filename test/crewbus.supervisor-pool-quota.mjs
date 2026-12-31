import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readRuntime, updateLane, listRuns, readManifest } from "../bin/lib/crew-store.js";
import { acquireLease, releaseLease } from "../bin/lib/lease.js";
import {
  mergeProviderLimitFailure,
  listProviderLimits,
  scopePause,
} from "../bin/lib/provider-limits.js";
import {
  shouldDelegatePoolToSupervisor,
  createPoolManifest,
  selectNextPoolLanes,
  completePoolIfDone,
} from "../bin/lib/supervisor-pool.js";
import { clearLimitAndUnblock } from "../bin/lib/supervisor.js";
import { checkProviderLimitGate } from "../bin/lib/supervisor-launch.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crewbus-sup-pool-quota-"));

try {
  // 1. Delegation check follows live lease
  assert.equal(shouldDelegatePoolToSupervisor(tmp), false);
  const lease = acquireLease(tmp, { ttlMs: 15000 });
  assert.equal(lease.acquired, true);
  assert.equal(shouldDelegatePoolToSupervisor(tmp), true);
  releaseLease(tmp, lease.owner);
  assert.equal(shouldDelegatePoolToSupervisor(tmp), false);
  console.log("PASS  pool: delegation follows live supervisor lease");

  // 2. createPoolManifest creates kind=pool with ordered queue & stamped scopes
  const pool = createPoolManifest(tmp, {
    poolId: "pool-1",
    poolSize: 2,
    queue: [
      { name: "p1", harness: "claude", quotaScope: "anthropic:a" },
      { name: "p2", harness: "claude", quotaScope: "anthropic:a" },
      { name: "p3", harness: "codex", quotaScope: "openai:b" },
    ],
  });
  assert.equal(pool.kind, "pool");
  assert.equal(pool.pool.poolSize, 2);
  assert.deepEqual(pool.pool.queue, ["p1", "p2", "p3"]);
  console.log("PASS  pool: createPoolManifest");

  // 3. Pause anthropic:a with two events — shorter reset must not overwrite longer reset
  const t1 = new Date(Date.now() + 120000).toISOString();
  const t2 = new Date(Date.now() + 30000).toISOString();
  mergeProviderLimitFailure(tmp, { scope: "anthropic:a", class: "quota_exhausted", resetAt: t1, resetSource: "explicit" });
  mergeProviderLimitFailure(tmp, { scope: "anthropic:a", class: "quota_exhausted", resetAt: t2, resetSource: "explicit" });
  const pause = scopePause(tmp, "anthropic:a");
  assert.equal(pause.pausedUntil, t1);
  assert.equal(listProviderLimits(tmp).scopes.length, 1);
  console.log("PASS  quota: max-merge ignores shorter reset");

  // 4. selectNextPoolLanes skips paused scope without reordering queue, launches unpaused scope
  const rt = readRuntime(tmp, pool.id).runtime;
  const sel = selectNextPoolLanes(tmp, pool, rt);
  assert.equal(sel.skippedPaused.length, 2);
  assert.deepEqual(sel.skippedPaused.map((x) => x.lane), ["p1", "p2"]);
  assert.equal(sel.toLaunch.length, 1);
  assert.equal(sel.toLaunch[0].lane, "p3");
  assert.equal(sel.allDone, false);
  console.log("PASS  pool: skips paused scopes without reordering");

  // 5. Concurrent gate check refuses paused scope with zero run intents
  const runsBefore = listRuns(tmp).length;
  const gate = await checkProviderLimitGate(tmp, { harness: "claude", quotaScope: "anthropic:a" });
  assert.equal(gate.allowed, false);
  assert.equal(listRuns(tmp).length, runsBefore);
  console.log("PASS  quota: gate refuses paused scope without run intent");

  // 6. clearLimitAndUnblock recovers non-terminal blocked lanes, preserves needs_attention
  updateLane(tmp, pool.id, "p1", { phase: "quota_blocked", quotaScope: "anthropic:a", quotaFailures: 1 });
  updateLane(tmp, pool.id, "p2", { phase: "needs_attention", quotaScope: "anthropic:a", quotaFailures: 4 });
  const clr = clearLimitAndUnblock(tmp, "anthropic:a", { reason: "operator_clear" });
  assert.deepEqual(clr.unblocked.map((x) => x.lane), ["p1"]);
  const rt2 = readRuntime(tmp, pool.id).runtime;
  assert.equal(rt2.lanes.p1.phase, "queued");
  assert.equal(rt2.lanes.p2.phase, "needs_attention");
  console.log("PASS  quota: clearLimitAndUnblock preserves needs_attention");

  // 7. completePoolIfDone resolves manifest with finishedAt
  completePoolIfDone(tmp, pool.id, { summary: "all done" });
  const doneM = readManifest(tmp, pool.id);
  assert.equal(doneM.state, "completed");
  assert.ok(doneM.pool.finishedAt);
  console.log("PASS  pool: completePoolIfDone sets completed + finishedAt");

  console.log("supervisor-pool-quota: all green");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
