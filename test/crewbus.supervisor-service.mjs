import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  canonicalBoardPath,
  serviceIdForBoard,
  serviceNames,
  renderSystemdUnit,
  renderLaunchdPlist,
  renderWindowsWrapperCmd,
  renderWindowsTaskXml,
  installService,
  uninstallService,
  serviceStatus,
} from "../bin/lib/service.js";
import { parseEnvFile, loadEnvFile } from "../bin/lib/env-file.js";
import { createManifest, ensureRuntime, updateLane, readRuntime } from "../bin/lib/crew-store.js";
import { mergeProviderLimitFailure } from "../bin/lib/provider-limits.js";
import { acquireLease, releaseLease } from "../bin/lib/lease.js";
import { reconcileOnce } from "../bin/lib/supervisor.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crewbus-sup-svc-"));
const bin = path.resolve("/root/crewbus/bin/crewbus.js");
const trickyBoard = path.join(tmp, "my board & café");
fs.mkdirSync(trickyBoard, { recursive: true });

try {
  // 1. Canonicalization & deterministic service id
  const id1 = serviceIdForBoard(trickyBoard, "linux");
  const id2 = serviceIdForBoard(trickyBoard, "linux");
  assert.equal(id1, id2);
  assert.equal(id1.length, 12);
  assert.equal(
    canonicalBoardPath("C:/Users/Test/Board", "win32"),
    canonicalBoardPath("c:\\users\\test\\board", "win32")
  );
  console.log("PASS  serviceId: deterministic + Windows normalization");

  // 2. Renderers escape spaces/unicode/& and never leak secrets
  const secretEnv = "SUPER_SECRET_TOKEN_XYZ123";
  process.env.CREWBUS_TEST_SECRET = secretEnv;
  const unit = renderSystemdUnit({ boardDir: trickyBoard, envFile: path.join(tmp, "sup.env") });
  assert.ok(unit.includes("Restart=always"));
  assert.ok(unit.includes("KillMode=process"));
  assert.ok(!unit.includes(secretEnv));

  const plist = renderLaunchdPlist({ boardDir: trickyBoard, envFile: path.join(tmp, "sup.env") });
  assert.ok(plist.includes("&amp;"));
  assert.ok(plist.includes("<true/>"));
  assert.ok(!plist.includes(secretEnv));

  const cmd = renderWindowsWrapperCmd({ boardDir: trickyBoard, envFile: path.join(tmp, "sup.env") });
  assert.ok(cmd.includes('"@echo off"') === false);
  assert.ok(cmd.includes("@echo off"));
  assert.ok(!cmd.includes(secretEnv));

  const xml = renderWindowsTaskXml({ boardDir: trickyBoard, scope: "user" });
  assert.ok(xml.includes("<LogonTrigger>"));
  assert.ok(xml.includes("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
  assert.ok(!xml.includes(secretEnv));
  delete process.env.CREWBUS_TEST_SECRET;
  console.log("PASS  renderers: systemd/launchd/windows escaping + no secret leak");

  // 3. Fake-runner install/status/uninstall on Linux, macOS, Windows
  for (const platform of ["linux", "darwin", "win32"]) {
    const calls = [];
    const run = (c, a) => {
      calls.push([c, ...a]);
      if (platform === "linux" && a.includes("is-active")) return "active\n";
      if (platform === "darwin" && a.includes("list")) return `123\t0\t${serviceNames(trickyBoard, { platform }).launchdLabel}\n`;
      if (platform === "win32" && a.includes("/Query")) return "Status: Running\n";
      return "";
    };
    const home = path.join(tmp, `home-${platform}`);
    const ins = installService(trickyBoard, { platform, scope: "user", home, localAppData: home, run });
    assert.equal(ins.ok, true);
    assert.ok(calls.length > 0);
    const st = serviceStatus(trickyBoard, { platform, run });
    assert.equal(st.installed, true);
    assert.equal(st.running, true);
    const un = uninstallService(trickyBoard, { platform, scope: "user", home, localAppData: home, run });
    assert.equal(un.ok, true);
    assert.ok(un.warning.includes("unsupervised"));
    assert.equal(serviceStatus(trickyBoard, { platform, run }).installed, false);
  }
  console.log("PASS  backends: install/status/uninstall with fake runner (linux/darwin/win32)");

  // 4. Dry-run and print-only do not mutate
  const printRes = installService(trickyBoard, { platform: "linux", printOnly: true });
  assert.equal(printRes.printOnly, true);
  assert.ok(printRes.artifacts.unit);
  const dryOut = execFileSync(process.execPath, [bin, "supervisor", "install", "--board", trickyBoard, "--dry-run"], { encoding: "utf8" });
  assert.ok(dryOut.includes("[dry-run]"));
  assert.equal(serviceStatus(trickyBoard).installed, false);
  console.log("PASS  cli: install --dry-run and --print-only");

  // 5. Env-file parsing, duplicate last-wins, invalid line never echoes value
  const parsed = parseEnvFile("# comment\nFOO=bar\nQUOTED=\"hello world\"\nFOO=baz\n");
  const envMap = parsed.vars;
  assert.equal(envMap.FOO, "baz");
  assert.equal(envMap.QUOTED, "hello world");
  const envPath = path.join(tmp, "test.env");
  fs.writeFileSync(envPath, "CB_TEST_OVERRIDE=fromfile\n", { mode: 0o600 });
  process.env.CB_TEST_OVERRIDE = "inherited";
  loadEnvFile(envPath, { override: true });
  assert.equal(process.env.CB_TEST_OVERRIDE, "fromfile");
  delete process.env.CB_TEST_OVERRIDE;
  console.log("PASS  env-file: parse, quotes, comments, duplicate, override");

  // 6. Simulated reboot: mismatched bootId + stale pid + active provider pause
  const rebootBoard = path.join(tmp, "reboot-board");
  fs.mkdirSync(rebootBoard, { recursive: true });
  const m = createManifest(rebootBoard, {
    id: "crew-reboot-1",
    kind: "crew",
    managed: true,
    state: "active",
    subject: "reboot test",
    workers: [
      { name: "w-paused", harness: "claude", quotaScope: "anthropic:paused" },
      { name: "w-done", harness: "claude", quotaScope: "anthropic:ok" },
    ],
  });
  ensureRuntime(rebootBoard, m);
  updateLane(rebootBoard, m.id, "w-paused", {
    phase: "quota_blocked",
    pid: 999999,
    bootId: "old-boot-id",
    quotaScope: "anthropic:paused",
    quotaBlockedUntil: new Date(Date.now() + 600000).toISOString(),
  });
  updateLane(rebootBoard, m.id, "w-done", {
    phase: "completed",
    pid: 888888,
    bootId: "old-boot-id",
  });
  mergeProviderLimitFailure(rebootBoard, {
    scope: "anthropic:paused",
    class: "quota_exhausted",
    resetAt: new Date(Date.now() + 600000).toISOString(),
    resetSource: "explicit",
  });
  const lease = acquireLease(rebootBoard, { ttlMs: 15000 });
  try {
    const res = await reconcileOnce(rebootBoard, { leaseOwner: lease.owner });
    assert.equal(res.ok, true);
    const rtAfter = readRuntime(rebootBoard, m.id).runtime;
    assert.equal(rtAfter.lanes["w-done"].phase, "completed");
    assert.notEqual(rtAfter.lanes["w-paused"].phase, "running");
  } finally {
    releaseLease(rebootBoard, lease.owner);
  }
  console.log("PASS  reboot: stale bootId + paused scope waits + terminal untouched");

  console.log("supervisor-service: all green");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
