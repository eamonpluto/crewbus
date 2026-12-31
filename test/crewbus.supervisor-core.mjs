import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  createManifest,
  ensureRuntime,
  updateLane,
  readRuntime,
  supervisorJournalPath,
} from "../bin/lib/crew-store.js";
import {
  mergeProviderLimitFailure,
  listProviderLimits,
} from "../bin/lib/provider-limits.js";
import {
  reconcileOnce,
  writeStatus,
  clearLimitAndUnblock,
  appendJournal,
} from "../bin/lib/supervisor.js";
import { acquireLease, releaseLease } from "../bin/lib/lease.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crewbus-sup-core-"));
const bin = path.resolve("bin/crewbus.js");

try {
  // 1. writeStatus on empty board
  const st0 = writeStatus(tmp);
  assert.equal(st0.lease.live, false);
  assert.deepEqual(st0.crews, []);
  assert.deepEqual(st0.providerLimits.scopes, []);
  console.log("PASS  status: empty board");

  // 2. reconcileOnce aborts immediately if lease is lost / not owned
  const lost = await reconcileOnce(tmp, { leaseOwner: { id: "fake-owner", pid: 999999 } });
  assert.equal(lost.ok, false);
  assert.equal(lost.leaseLost, true);
  console.log("PASS  reconcileOnce: aborts on lease loss");

  // 3. appendJournal writes sanitized entry
  const ev = appendJournal(tmp, { type: "test_event", crewId: "c1", lane: "w1", reason: "ok" });
  assert.equal(ev.by, "supervisor");
  assert.ok(fs.existsSync(supervisorJournalPath(tmp)));
  console.log("PASS  journal: append sanitized event");

  // 4. clearLimitAndUnblock unblocks non-terminal lane, leaves needs_attention untouched
  const m = createManifest(tmp, {
    id: "crew-test-1",
    kind: "crew",
    managed: true,
    state: "active",
    subject: "test crew",
    workers: [
      { name: "w1", harness: "claude", quotaScope: "anthropic:default" },
      { name: "w2", harness: "claude", quotaScope: "anthropic:default" },
    ],
  });
  ensureRuntime(tmp, m);
  updateLane(tmp, m.id, "w1", {
    phase: "quota_blocked",
    quotaScope: "anthropic:default",
    quotaFailures: 2,
    quotaBlockedUntil: new Date(Date.now() + 60000).toISOString(),
  });
  updateLane(tmp, m.id, "w2", {
    phase: "needs_attention",
    quotaScope: "anthropic:default",
    quotaFailures: 5,
  });
  mergeProviderLimitFailure(tmp, {
    scope: "anthropic:default",
    class: "quota_exhausted",
    resetAt: new Date(Date.now() + 60000).toISOString(),
    resetSource: "explicit",
  });
  assert.equal(listProviderLimits(tmp).scopes.length, 1);

  const clr = clearLimitAndUnblock(tmp, "anthropic:default", { reason: "test_clear" });
  assert.equal(clr.ok, true);
  assert.equal(clr.unblocked.length, 1);
  assert.equal(clr.unblocked[0].lane, "w1");
  const rtAfter = readRuntime(tmp, m.id).runtime;
  assert.equal(rtAfter.lanes.w1.phase, "queued");
  assert.equal(rtAfter.lanes.w1.quotaFailures, 0);
  assert.equal(rtAfter.lanes.w1.quotaBlockedUntil, null);
  assert.equal(rtAfter.lanes.w2.phase, "needs_attention");
  console.log("PASS  clearLimitAndUnblock: unblocks non-terminal only");

  // 5. CLI smoke: supervisor status --json & limits --json
  const out = execFileSync(process.execPath, [bin, "supervisor", "status", "--board", tmp, "--json"], { encoding: "utf8" });
  const parsed = JSON.parse(out);
  assert.equal(parsed.crews.length, 1);
  assert.equal(parsed.crews[0].id, "crew-test-1");
  console.log("PASS  cli: supervisor status --json");

  // 6. CLI smoke: clear-limit refuses --from
  let refused = false;
  try {
    execFileSync(process.execPath, [bin, "supervisor", "clear-limit", "--board", tmp, "--scope", "anthropic:default", "--from", "orchestrator"], { stdio: "pipe" });
  } catch {
    refused = true;
  }
  assert.equal(refused, true);
  console.log("PASS  cli: clear-limit refuses --from");

  // 7. acquireLease + reconcileOnce succeeds with valid owner
  const lease = acquireLease(tmp, { ttlMs: 15000 });
  assert.equal(lease.acquired, true);
  try {
    const res = await reconcileOnce(tmp, { leaseOwner: lease.owner });
    assert.equal(res.leaseLost, false);
    assert.equal(res.ok, true);
  } finally {
    releaseLease(tmp, lease.owner);
  }
  console.log("PASS  reconcileOnce: runs with held lease");

  console.log("supervisor-core: all green");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
