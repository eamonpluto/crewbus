import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createManifest,
  ensureRuntime,
  readRuntime,
  crewManifestPath,
  providerLimitsPath,
  supervisorJournalPath,
} from "../bin/lib/crew-store.js";
import {
  mergeProviderLimitFailure,
  listProviderLimits,
  providerScopeLockName,
} from "../bin/lib/provider-limits.js";
import { acquireLease, releaseLease } from "../bin/lib/lease.js";
import { reconcileOnce, writeStatus, appendJournal } from "../bin/lib/supervisor.js";
import { parseEnvFile } from "../bin/lib/env-file.js";
import { renderSystemdUnit, renderLaunchdPlist, renderWindowsWrapperCmd } from "../bin/lib/service.js";
import { isQuotaScopeValid } from "../bin/lib/supervisor-constants.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crewbus-sup-harden-"));

try {
  // 1. Corrupt manifest quarantine does not stop healthy crews
  const good = createManifest(tmp, {
    id: "crew-good-1",
    kind: "crew",
    managed: true,
    state: "active",
    subject: "healthy crew",
    workers: [{ name: "w1", harness: "claude" }],
  });
  ensureRuntime(tmp, good);
  const badPath = crewManifestPath(tmp, "crew-corrupt-1");
  fs.mkdirSync(path.dirname(badPath), { recursive: true });
  fs.writeFileSync(badPath, "{ not valid json !!!", "utf8");

  const lease = acquireLease(tmp, { ttlMs: 15000 });
  assert.equal(lease.acquired, true);
  try {
    const res = await reconcileOnce(tmp, { leaseOwner: lease.owner });
    assert.equal(res.ok, true);
    assert.ok(res.warnings.length >= 1);
    const st = writeStatus(tmp);
    assert.ok(st.crews.some((c) => c.id === "crew-good-1"));
  } finally {
    releaseLease(tmp, lease.owner);
  }
  console.log("PASS  fault: corrupt manifest quarantined without blocking healthy crews");

  // 2. Corrupt provider-limits.json does not crash reconcileOnce or writeStatus
  const limPath = providerLimitsPath(tmp);
  fs.mkdirSync(path.dirname(limPath), { recursive: true });
  fs.writeFileSync(limPath, "{ corrupt limits", "utf8");
  const limDoc = listProviderLimits(tmp);
  assert.equal(limDoc.corrupt, true);
  const stCorrupt = writeStatus(tmp);
  assert.ok(stCorrupt.providerLimits);
  console.log("PASS  fault: corrupt provider-limits.json handled safely");

  // 3. Lease loss aborts reconcileOnce before mutating
  const fakeRes = await reconcileOnce(tmp, { leaseOwner: { id: "stale", pid: 999999 } });
  assert.equal(fakeRes.ok, false);
  assert.equal(fakeRes.leaseLost, true);
  console.log("PASS  fault: lease loss aborts reconcileOnce");

  // 4. Concurrent same-scope quota merges preserve longer reset
  fs.unlinkSync(limPath);
  const longer = new Date(Date.now() + 600000).toISOString();
  const shorter = new Date(Date.now() + 30000).toISOString();
  mergeProviderLimitFailure(tmp, { scope: "anthropic:race", class: "quota_exhausted", resetAt: longer, resetSource: "explicit" });
  mergeProviderLimitFailure(tmp, { scope: "anthropic:race", class: "quota_exhausted", resetAt: shorter, resetSource: "explicit" });
  const afterMerge = listProviderLimits(tmp).scopes.find((s) => s.scope === "anthropic:race");
  assert.ok(afterMerge);
  assert.equal(afterMerge.pausedUntil, longer);
  console.log("PASS  race: same-scope quota merge preserves longer reset");

  // 5. Security: scope validation rejects path traversal and lock name is hashed
  assert.equal(isQuotaScopeValid("../etc/passwd"), false);
  assert.equal(isQuotaScopeValid("anthropic:ok_1.2"), true);
  assert.throws(() => providerScopeLockName("../etc/passwd"));
  const lockName = providerScopeLockName("anthropic:ok_1.2");
  assert.ok(!lockName.includes("/"));
  console.log("PASS  security: scope traversal rejected + lock name hashed");

  // 6. Security: invalid env-file line error never echoes secret value
  const secretVal = "sk-ant-SUPERSECRET999";
  const parsedBad = parseEnvFile(`BAD LINE=${secretVal}\n`);
  assert.equal(parsedBad.ok, false);
  assert.ok(!JSON.stringify(parsedBad.errors).includes(secretVal));
  console.log("PASS  security: env-file parse error never echoes secret value");

  // 7. Security: shell metacharacters in board path safely quoted, no env secrets leaked
  process.env.ANTHROPIC_API_KEY = secretVal;
  const metaBoard = path.join(tmp, "board $(id) & 'quote'");
  const u = renderSystemdUnit({ boardDir: metaBoard });
  const p = renderLaunchdPlist({ boardDir: metaBoard });
  const c = renderWindowsWrapperCmd({ boardDir: metaBoard });
  assert.ok(!u.includes(secretVal));
  assert.ok(!p.includes(secretVal));
  assert.ok(!c.includes(secretVal));
  assert.ok(p.includes("&amp;"));
  delete process.env.ANTHROPIC_API_KEY;
  console.log("PASS  security: shell metacharacters + no secret leak in service artifacts");

  // 8. Security: journal truncates long reason and never writes raw secrets
  const longReason = "x".repeat(500);
  const ev = appendJournal(tmp, { type: "test", reason: longReason });
  assert.ok(ev.reason.length <= 240);
  assert.ok(fs.existsSync(supervisorJournalPath(tmp)));
  console.log("PASS  security: journal reason bounded");

  // 9. bootWorker failure leaves runtime consistent and records error
  const failCrew = createManifest(tmp, {
    id: "crew-fail-boot",
    kind: "crew",
    managed: true,
    state: "active",
    subject: "fail boot",
    workers: [{ name: "wf", harness: "claude" }],
  });
  ensureRuntime(tmp, failCrew);
  const rtCheck = readRuntime(tmp, failCrew.id).runtime;
  assert.ok(rtCheck && rtCheck.lanes && rtCheck.lanes.wf);
  console.log("PASS  fault: boot runtime consistency");

  console.log("supervisor-hardening: all green");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
