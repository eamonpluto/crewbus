import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ensureBoard, dirs, writeJson, readJson, VALUE_FLAGS } from "../bin/lib/store.js";
import { getHostId, currentBootId, clearBootIdCache, newRunId } from "../bin/lib/host.js";
import {
  processIdentity, pidStartTime, isPidStale, killLaneProcess, laneObservation,
} from "../bin/lib/process.js";
import {
  DEFAULT_POLICY, POLICY_LIMITS, PROVIDER_FAILURE_CLASSES, LANE_PHASES,
  MANIFEST_STATES, WORKER_DESIRED_STATES, SCOPE_STATES, PROVIDER_RESET_SOURCES,
  SUPERVISOR_CONTRACT_VERSION, isQuotaScopeValid,
} from "../bin/lib/supervisor-constants.js";
import {
  createManifest, readManifest, listManifests, loadManifests, updateManifest,
  resolveManifest, rearmManifest, adoptManifest, validateManifest,
  crewManifestPath, crewRuntimePath, orchestratorRuntimePath, runPath,
  readRuntime, ensureRuntime, updateLane, readOrchestratorRuntime,
  ensureOrchestratorRuntime, writeRunIntent, readRun, finishRun, listRuns,
  getUnresolvedRunIntents, rebuildRuntime, deriveOrchestratorDesired,
} from "../bin/lib/crew-store.js";
import { deliverDMs } from "../bin/lib/mail.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
let failures = 0;
const check = (label, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const cleanup = (dir) => { for (let i = 0; i < 10; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { /* retry */ } } };

// ---- R0.1 contract, dirs, constants ----
{
  const contract = JSON.parse(fs.readFileSync(path.join(HERE, "..", "packages", "contracts", "supervisor.json"), "utf8"));
  check("contract: parses with version 1", contract.version === 1 && contract.manifest.states.join(",") === MANIFEST_STATES.join(","));
  check("contract: lists provider classes + pause shape", contract.providerFailure.classes.join(",") === PROVIDER_FAILURE_CLASSES.join(",") && contract.providerFailure.providerLimits.file === "supervisor/provider-limits.json");
  check("contract: status top-level includes providerLimits", contract.status.topLevel.includes("providerLimits") && contract.status.topLevel.includes("crews"));
  const root = path.join(mk("cb-found-"), ".crewbus");
  const d = ensureBoard(root);
  for (const k of ["crews", "supervisor", "supervisorRuntime", "supervisorRuns"]) {
    check(`board layout: ${k} exists`, !!d[k] && fs.statSync(d[k]).isDirectory());
  }
  check("board layout: legacy dirs still exist", ["agents", "dm", "locks", "logs"].every((k) => fs.statSync(path.join(root, k)).isDirectory()));
  check("value flags: supervisor flags present", ["--crew", "--scope", "--env-file", "--interval", "--summary", "--reason"].every((f) => VALUE_FLAGS.has(f)));
  check("defaults: object + arrays frozen", Object.isFrozen(DEFAULT_POLICY) && Object.isFrozen(DEFAULT_POLICY.backoffMs) && Object.isFrozen(DEFAULT_POLICY.quotaOpaqueBackoffMs));
  check("defaults: quota policy values", DEFAULT_POLICY.respectProviderLimits === true && DEFAULT_POLICY.quotaAutoResume === true && DEFAULT_POLICY.maxQuotaWaitMs === 604800000 && DEFAULT_POLICY.maxQuotaFailures === 4 && DEFAULT_POLICY.quotaOpaqueBackoffMs.join(",") === "120000,300000,900000" && DEFAULT_POLICY.quotaResumeJitterMs === 60000 && DEFAULT_POLICY.quotaResetGraceMs === 30000);
  check("constants: scope rules + phases", isQuotaScopeValid("anthropic-work") && !isQuotaScopeValid("Bad Scope!") && !isQuotaScopeValid("") && LANE_PHASES.includes("quota_blocked") && WORKER_DESIRED_STATES.includes("queued") && SCOPE_STATES.length === 2 && SUPERVISOR_CONTRACT_VERSION === 1);
  cleanup(path.dirname(root));
}

// ---- host identity ----
{
  const dir = mk("cb-host-");
  const p = path.join(dir, "host-id");
  const env = {};
  const a = getHostId({ path: p, env, newId: () => "host-fixed-1" });
  const b = getHostId({ path: p, env });
  check("hostId: persisted across calls", a === "host-fixed-1" && b === a);
  check("hostId: override via env", getHostId({ path: p, env: { CREWBUS_HOST_ID: "override-host" } }) === "override-host");
  if (process.platform !== "win32") check("hostId: file mode 0600", (fs.statSync(p).mode & 0o777) === 0o600);
  clearBootIdCache();
  const bootEnv = currentBootId({ env: { CREWBUS_BOOT_ID: "boot-env-1" } });
  check("bootId: env override", bootEnv === "boot-env-1");
  clearBootIdCache();
  const boot = currentBootId();
  check("bootId: probe returns string or null without throwing", boot === null || typeof boot === "string");
  check("runId: unique + prefixed", /^run-\d{6}-\d{6}-[0-9a-f]{8}$/.test(newRunId()));
  cleanup(dir);
}

// ---- process identity + safe kill ----
{
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  await sleep(80);
  const ident = processIdentity(child.pid);
  check("processIdentity: live child with start time", ident.alive === true && typeof ident.startTime === "number");
  check("processIdentity: invalid pid", processIdentity(-1).alive === false && processIdentity("x").alive === false);
  const host = "host-test-kill";
  const boot = "boot-current";
  const rBoot = await killLaneProcess(child.pid, { recordHostId: host, recordBootId: "boot-old", currentHostId: host, currentBootId: boot });
  check("killLaneProcess: boot mismatch refuses to kill", rBoot.result === "boot-mismatch" && ident.alive === true);
  const rHost = await killLaneProcess(child.pid, { recordHostId: "other-host", currentHostId: host, recordBootId: boot, currentBootId: boot });
  check("killLaneProcess: host mismatch refuses to kill", rHost.result === "host-mismatch" && processIdentity(child.pid).alive === true);
  const oldStart = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  check("isPidStale: old spawnedAt flags recycled", isPidStale(child.pid, oldStart) === true);
  const rStale = await killLaneProcess(child.pid, { recordHostId: host, currentHostId: host, recordBootId: boot, currentBootId: boot, startedAt: oldStart });
  check("killLaneProcess: stale pid refuses to kill", rStale.result === "pid-stale" && processIdentity(child.pid).alive === true);
  const rOk = await killLaneProcess(child.pid, { recordHostId: host, currentHostId: host, recordBootId: boot, currentBootId: boot, startedAt: new Date().toISOString() });
  check("killLaneProcess: matching identity kills", rOk.result === "killed" || rOk.result === "already-exited");
  await sleep(30);
  check("killLaneProcess: process gone after kill", processIdentity(child.pid).alive === false);
  check("killLaneProcess: no-pid", (await killLaneProcess(null, {})).result === "no-pid");
}

// ---- laneObservation ----
{
  const root = mk("cb-obs-");
  const d = ensureBoard(path.join(root, ".crewbus"));
  process.env.CREWBUS_BOOT_ID = "boot-obs-current";
  clearBootIdCache();
  const logRel = "logs/w1.log";
  fs.writeFileSync(path.join(d.root, logRel), "x".repeat(400));
  fs.writeFileSync(path.join(d.agents, "w1.json"), JSON.stringify({
    name: "w1", spawnedBy: "orchestrator", briefId: "msg-brief-1", spawnedPid: null,
    spawnedAt: "2026-12-30T00:00:00.000Z", hostId: getHostId(), bootId: "boot-obs-old",
  }));
  const manifest = {
    id: "crew-obs", kind: "crew", state: "active",
    workers: [{ name: "w1", briefId: "msg-brief-1", desired: "running", lifetime: "oneshot", budgetTokens: 10, budgetMinutes: 0.001, deadlineAt: new Date(Date.now() - 1000).toISOString(), originalLogPath: logRel }],
  };
  const runtime = { lanes: { w1: { phase: "running", pid: process.pid, hostId: getHostId(), bootId: "boot-obs-old", startedAt: new Date().toISOString(), logPath: logRel } } };
  let obs = laneObservation(d, manifest, manifest.workers[0], runtime.lanes.w1, (Date.now() + 60000));
  check("observation: boot mismatch marks stale/dead", obs.bootMismatch === true && obs.stale === true && obs.alive === false);
  process.env.CREWBUS_BOOT_ID = "boot-obs-old";
  clearBootIdCache();
  obs = laneObservation(d, manifest, manifest.workers[0], runtime.lanes.w1, (Date.now() + 60000));
  check("observation: live matching lane adopted", obs.alive === true && obs.stale === false);
  check("observation: budget/deadline exceeded", obs.budget.overTokens === true && obs.budget.overMinutes === true && obs.budget.pastDeadline === true && obs.budget.exceeded === true);
  check("observation: log idle stats", obs.logSize === 400 && typeof obs.logIdleMs === "number");
  check("observation: no reply initially", obs.reply === null);
  deliverDMs(d, { from: "w1", recipients: ["orchestrator"], body: "checkpoint", replyTo: "msg-brief-1", checkpoint: true });
  obs = laneObservation(d, manifest, manifest.workers[0], runtime.lanes.w1, (Date.now() + 60000));
  check("observation: checkpoint is not completion reply", obs.reply === null && obs.terminal === false);
  deliverDMs(d, { from: "w1", recipients: ["orchestrator"], body: "final summary", replyTo: "msg-brief-1" });
  obs = laneObservation(d, manifest, manifest.workers[0], runtime.lanes.w1, (Date.now() + 60000));
  check("observation: non-checkpoint reply detected", !!obs.reply && typeof obs.reply.id === "string");
  delete process.env.CREWBUS_BOOT_ID;
  clearBootIdCache();
  cleanup(root);
}

// ---- manifest CRUD / validation / quarantine / runtime / journal ----
{
  const root = mk("cb-store-");
  const d = ensureBoard(path.join(root, ".crewbus"));
  const fields = {
    kind: "crew", createdBy: "tester", cwd: root,
    mission: { subject: "harden parser", body: "do work", rev: "abc1234" },
    policy: { maxLaneRespawns: 2, quotaAutoResume: true },
    orchestrator: { harness: "opencode", model: "anthropic/claude-sonnet", quotaScope: "anthropic-work" },
    workers: [{ name: "w1", briefId: "msg-1", desired: "running", harness: "claude", quotaScope: "anthropic", promptPath: "logs/w1.prompt.md", originalLogPath: "logs/w1.log" },
              { name: "w2", briefId: "msg-2", desired: "running", harness: "codex" }],
  };
  const created = createManifest(d, fields);
  check("manifest: create normalizes + validates", created.version === 1 && created.id.startsWith("crew-") && created.state === "active" && created.policy.managed === true && created.policy.maxQuotaFailures === 4);
  check("manifest: file path", fs.existsSync(crewManifestPath(d, created.id)));
  check("manifest: read roundtrip", readManifest(d, created.id).id === created.id && listManifests(d).length === 1);
  check("manifest: events unknown fields preserved", (() => { const m = updateManifest(d, created.id, (x) => { x.customFutureField = { a: 1 }; return x; }).id; return readManifest(d, m).customFutureField.a === 1; })());
  const badQuota = validateManifest({ ...created, workers: [{ ...created.workers[0], quotaScope: "BAD SCOPE!" }] });
  check("manifest: invalid quotaScope rejected", badQuota.ok === false && badQuota.errors.some((e) => /quotaScope/.test(e)));
  const badPolicy = validateManifest({ ...created, policy: { ...created.policy, maxQuotaFailures: 0, backoffMs: [] } });
  check("manifest: invalid policy bounds rejected", badPolicy.ok === false);
  const badPath = validateManifest({ ...created, workers: [{ ...created.workers[0], promptPath: "../escape.md" }] });
  check("manifest: unsafe relative prompt path rejected", badPath.ok === false);
  const badVersion = validateManifest({ ...created, version: 99 });
  check("manifest: unknown version rejected", badVersion.ok === false);
  check("manifest: create duplicate throws EEXIST", (() => { try { createManifest(d, { ...fields, id: created.id }); return false; } catch (e) { return e.code === "EEXIST"; } })());

  // concurrent updates under per-crew lock lose no fields
  const URL_CREW = pathToFileURL(path.resolve("bin/lib/crew-store.js")).href;
  const updater = (key) => spawn(process.execPath, ["--input-type=module", "-e", `
    import { updateManifest } from ${JSON.stringify(URL_CREW)};
    const d = { root: ${JSON.stringify(d.root)}, locks: ${JSON.stringify(d.locks)} };
    for (let i = 0; i < 8; i++) {
      updateManifest(d, ${JSON.stringify(created.id)}, (m) => { m.concurrent = m.concurrent || {}; m.concurrent[${JSON.stringify(key)}] = i + 1; return m; });
    }
  `], { stdio: "ignore" });
  const procs = ["a", "b", "c", "d"].map(updater);
  await Promise.all(procs.map((p) => new Promise((res) => p.on("close", res))));
  const after = readManifest(d, created.id);
  check("manifest: concurrent updates keep all fields", after.concurrent && ["a", "b", "c", "d"].every((k) => after.concurrent[k] === 8) && after.customFutureField.a === 1);

  // runtime missing fallback + update + epoch
  check("runtime: missing file returns null", readRuntime(d, created.id).runtime === null);
  const rebuilt = ensureRuntime(d, after);
  check("runtime: rebuilt from manifest with version/epoch/lanes", rebuilt.version === 1 && rebuilt.epoch === 0 && rebuilt.lanes.w1 && rebuilt.lanes.w2 && rebuilt.rebuilt === true);
  updateLane(d, created.id, "w1", { phase: "running", pid: process.pid, attempts: 2, quotaScope: "anthropic", quotaFailures: 1 }, { epoch: 3 });
  const rt = readRuntime(d, created.id).runtime;
  check("runtime: updateLane persists quota fields + epoch", rt.epoch === 3 && rt.lanes.w1.phase === "running" && rt.lanes.w1.attempts === 2 && rt.lanes.w1.quotaFailures === 1 && rt.lanes.w2.phase === "pending");
  check("runtime: file path", fs.existsSync(crewRuntimePath(d, created.id)));
  check("runtime: orchestrator fallback", ensureOrchestratorRuntime(d).lanes.orchestrator && fs.existsSync(orchestratorRuntimePath(d)));

  // resolve / rearm / adopt
  resolveManifest(d, created.id, { state: "completed", by: "orchestrator", reason: "done", summary: "all good" });
  let m = readManifest(d, created.id);
  check("manifest: resolve marks completed + resolution", m.state === "completed" && m.resolution.by === "orchestrator" && m.resolution.summary === "all good");
  rearmManifest(d, created.id);
  m = readManifest(d, created.id);
  check("manifest: rearm active + clear resolution", m.state === "active" && m.resolution === null);
  const adhoc = createManifest(d, { kind: "ad-hoc", workers: [{ name: "x1", harness: "opencode" }] });
  check("manifest: ad-hoc defaults unmanaged", adhoc.policy.managed === false);
  adoptManifest(d, adhoc.id);
  check("manifest: adopt flips managed", readManifest(d, adhoc.id).policy.managed === true);

  // corrupt/invalid quarantine + warning
  fs.writeFileSync(path.join(d.crews, "crew-corrupt.json"), "{ not json");
  writeJson(path.join(d.crews, "crew-invalid.json"), { version: 1, id: "crew-invalid", kind: "nope", state: "weird", workers: [] });
  const loaded = loadManifests(d, { quarantine: true });
  check("manifest: corrupt/invalid excluded with warnings", loaded.manifests.length === 2 && loaded.warnings.some((w) => /corrupt manifest crew-corrupt/.test(w)) && loaded.warnings.some((w) => /invalid manifest crew-invalid/.test(w)));
  const qfiles = fs.readdirSync(d.crews).filter((f) => f.includes(".corrupt-"));
  check("manifest: corrupt files quarantined not deleted", qfiles.length === 2 && !fs.existsSync(path.join(d.crews, "crew-corrupt.json")));

  // run journal
  const intent = writeRunIntent(d, { crewId: created.id, lane: "w1", kind: "worker", quotaScope: "anthropic", promptPath: "logs/w1.prompt.md", logPath: "logs/w1.log" });
  check("journal: intent written with paths", intent.phase === "intent" && intent.logPath === "logs/w1.log" && intent.promptPath === "logs/w1.prompt.md" && fs.existsSync(runPath(d, intent.runId)));
  check("journal: unresolved intent listed", getUnresolvedRunIntents(d).some((r) => r.runId === intent.runId));
  finishRun(d, intent.runId, { phase: "spawned", pid: process.pid, hostId: "h1" });
  const doneRun = readRun(d, intent.runId);
  check("journal: finish spawned records pid/host", doneRun.phase === "spawned" && doneRun.pid === process.pid && doneRun.hostId === "h1" && doneRun.completedAt);
  check("journal: resolved intent no longer unresolved", !getUnresolvedRunIntents(d).some((r) => r.runId === intent.runId));
  const intent2 = writeRunIntent(d, { crewId: created.id, lane: "w2", logPath: "logs/w2.log" });
  check("journal: list includes both", listRuns(d).runs.length === 2);
  check("journal: bad writeRunIntent rejected", (() => { try { writeRunIntent(d, { crewId: created.id, lane: "../x", runId: "bad/id" }); return false; } catch { return true; } })());
  void intent2;

  // orchestrator desired derivation
  const manifestA = readManifest(d, created.id);
  const orchOnly = createManifest(d, { kind: "orchestrator", orchestrator: { harness: "opencode", model: "openai/gpt" }, workers: [] });
  const stoppedCrew = createManifest(d, { kind: "crew", orchestrator: { harness: "claude" }, workers: [{ name: "s1", harness: "claude" }] });
  resolveManifest(d, stoppedCrew.id, { state: "stopped" });
  const all = listManifests(d);
  const desired = deriveOrchestratorDesired({ manifests: all, orchestratorRuntime: null });
  check("orchestrator desired: active orchestrated manifests => true", desired.desired === true && desired.crewIds.includes(manifestA.id) && desired.crewIds.includes(orchOnly.id) && desired.crewIds.length === 2);
  check("orchestrator desired: source earliest active", desired.sourceCrewId === manifestA.id && desired.spec && desired.spec.harness === "opencode");
  const stoppedDesired = deriveOrchestratorDesired({ manifests: all, orchestratorRuntime: { desired: "stopped" } });
  check("orchestrator desired: operator stop override", stoppedDesired.desired === false && stoppedDesired.reason === "operator-stop");
  const budgetDesired = deriveOrchestratorDesired({ manifests: all, orchestratorRuntime: { lanes: { orchestrator: { phase: "exhausted", reason: "budget" } } } });
  check("orchestrator desired: budget exhausted => stop", budgetDesired.desired === false && budgetDesired.reason === "budget");
  const noDesired = deriveOrchestratorDesired({ manifests: all.filter((x) => x.id === stoppedCrew.id), orchestratorRuntime: null });
  check("orchestrator desired: no active => false", noDesired.desired === false && noDesired.reason === "no-active-crews");
  cleanup(root);
}

if (failures) process.exit(1);
console.log("supervisor-foundations: all green");
