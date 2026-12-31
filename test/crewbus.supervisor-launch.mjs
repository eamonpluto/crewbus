import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  readRuntime,
  readOrchestratorRuntime,
  listRuns,
  loadManifests,
} from "../bin/lib/crew-store.js";
import { mergeProviderLimitFailure, isScopePaused } from "../bin/lib/provider-limits.js";
import {
  checkProviderLimitGate,
  bootManagedLane,
  recordSpawnManifest,
  markStoppedForKill,
} from "../bin/lib/supervisor-launch.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crewbus-sup-launch-"));

try {
  // 1. recordSpawnManifest stamps quotaScope and initializes runtime
  const m = recordSpawnManifest(tmp, {
    id: "crew-launch-1",
    kind: "crew",
    managed: true,
    subject: "launch test",
    workers: [{ name: "w1", harness: "claude" }],
  });
  assert.ok(m.workers[0].quotaScope);
  assert.ok(readRuntime(tmp, m.id).runtime);
  console.log("PASS  recordSpawnManifest: stamps quotaScope + runtime");

  // 2. bootManagedLane succeeds when scope is unpaused
  const okRes = await bootManagedLane(tmp, {
    crewId: m.id,
    lane: "w1",
    spec: m.workers[0],
    runFn: async () => ({ ok: true, pid: 12345 }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.pid, 12345);
  assert.equal(readRuntime(tmp, m.id).runtime.lanes.w1.phase, "running");
  const runsAfterOk = listRuns(tmp).length;
  console.log("PASS  bootManagedLane: records run intent/result + runtime");

  // 3. Pause the scope
  const scope = m.workers[0].quotaScope;
  mergeProviderLimitFailure(tmp, {
    scope,
    class: "quota_exhausted",
    resetAt: new Date(Date.now() + 60000).toISOString(),
    resetSource: "explicit",
  });

  // 4. bootManagedLane refuses paused scope without writing run intent
  const refRes = await bootManagedLane(tmp, {
    crewId: m.id,
    lane: "w1",
    spec: m.workers[0],
    runFn: async () => ({ ok: true, pid: 99999 }),
  });
  assert.equal(refRes.ok, false);
  assert.equal(refRes.refused, true);
  assert.equal(listRuns(tmp).length, runsAfterOk);
  console.log("PASS  bootManagedLane: refuses paused scope with no run intent");

  // 5. Remote caller cannot bypass pause
  const remoteBypass = await checkProviderLimitGate(tmp, m.workers[0], {
    ignoreLimitPause: true,
    isLocalOperator: false,
  });
  assert.equal(remoteBypass.allowed, false);
  console.log("PASS  checkProviderLimitGate: refuses remote ignore-limit-pause");

  // 6. Local operator one-shot bypass allowed, pause remains active
  const localBypass = await checkProviderLimitGate(tmp, m.workers[0], {
    ignoreLimitPause: true,
    isLocalOperator: true,
  });
  assert.equal(localBypass.allowed, true);
  assert.equal(localBypass.bypassed, true);
  assert.equal(isScopePaused(tmp, scope), true);
  console.log("PASS  checkProviderLimitGate: local bypass keeps pause active");

  // 7. markStoppedForKill stops orchestrator and --all active crews
  const stopped = markStoppedForKill(tmp, { orchestrator: true, all: true, reason: "test_stop" });
  assert.ok(stopped.some((s) => s.kind === "orchestrator"));
  assert.ok(stopped.some((s) => s.kind === "crew" && s.crewId === m.id));
  assert.equal(readOrchestratorRuntime(tmp).runtime.lanes.orchestrator.desiredStopped, true);
  assert.equal(loadManifests(tmp).manifests.find((x) => x.id === m.id).state, "stopped");
  console.log("PASS  markStoppedForKill: marks orchestrator + all crews stopped");

  console.log("supervisor-launch: all green");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
