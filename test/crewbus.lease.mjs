import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  acquireLease, renewLease, releaseLease, readLease, leaseIsLive, assertLeaseOwner,
  acquireDirLock, releaseDirLock, withDirLockSync, withDirLock, dirLockPath,
  leaseDirPath, leaseEpochPath,
} from "../bin/lib/lease.js";

let failures = 0;
const check = (label, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LEASE_URL = pathToFileURL(path.resolve("bin/lib/lease.js")).href;
const tmpBoard = () => fs.mkdtempSync(path.join(os.tmpdir(), "cb-lease-"));

function runNode(code, env = {}) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const done = new Promise((resolve) => child.on("close", (code2, signal) => resolve({ code: code2, signal, out, err })));
  return { child, done, get out() { return out; }, get err() { return err; } };
}

function waitForLine(p, needle, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const t = setInterval(() => {
      if (p.out.includes(needle)) { clearInterval(t); resolve(); }
      else if (Date.now() - start > timeoutMs) { clearInterval(t); reject(new Error(`timeout waiting for ${needle}: ${p.out} ${p.err}`)); }
    }, 10);
  });
}

const cleanup = (dir) => { for (let i = 0; i < 10; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { /* retry */ } } };

process.env.CREWBUS_HOST_ID = "test-host";
process.env.CREWBUS_BOOT_ID = "boot-1";

// ---- basic acquire / renew / release / epoch ----
{
  const d = { root: tmpBoard(), locks: null };
  d.locks = path.join(d.root, "locks");
  const a = acquireLease(d, { ttlMs: 5000 });
  check("acquire: first succeeds", a.acquired && a.epoch === 1 && a.owner.pid === process.pid);
  check("acquire: lease dir + owner file", fs.existsSync(path.join(leaseDirPath(d), "owner.json")));
  check("leaseIsLive true", leaseIsLive(d) === true);
  const holder = readLease(d);
  check("readLease owner", holder && holder.ownerId === a.owner.ownerId && holder.epoch === 1);
  const before = Date.parse(holder.expiresAt);
  await sleep(15);
  const r = renewLease(d, a.owner, { ttlMs: 9000 });
  check("renew: updates expiry", r && Date.parse(r.expiresAt) > before);
  check("assertLeaseOwner ok", assertLeaseOwner(d, a.owner).epoch === 1);
  const b = acquireLease(d, { ttlMs: 5000 });
  check("acquire: live lease blocks second", b.acquired === false && b.epoch === 1 && b.holder && b.holder.pid === process.pid);
  check("release: owner succeeds", releaseLease(d, a.owner) === true);
  check("release: lease gone", readLease(d) === null && leaseIsLive(d) === false);
  check("assertLeaseOwner after release throws ELEASE", (() => { try { assertLeaseOwner(d, a.owner); return false; } catch (e) { return e.code === "ELEASE"; } })());
  const c = acquireLease(d, { ttlMs: 5000 });
  check("acquire: epoch increments from persisted epoch", c.acquired && c.epoch === 2);
  releaseLease(d, c.owner);
  cleanup(d.root);
}

// ---- lost lease detection ----
{
  const d = { root: tmpBoard() };
  const a = acquireLease(d, { ttlMs: 5000 });
  const ownerPath = path.join(leaseDirPath(d), "owner.json");
  const doc = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
  doc.token = "someone-else";
  fs.writeFileSync(ownerPath, JSON.stringify(doc));
  check("renew: lost lease returns null", renewLease(d, a.owner) === null);
  check("assertLeaseOwner: detects lost lease", (() => { try { assertLeaseOwner(d, a.owner); return false; } catch (e) { return e.code === "ELEASE"; } })());
  check("release: non-owner fails", releaseLease(d, a.owner) === false);
  // Expiry via explicit now.
  const d2 = { root: tmpBoard() };
  const e = acquireLease(d2, { ttlMs: 1000, now: 100000 });
  check("leaseIsLive respects expiry", leaseIsLive(d2, { now: 100500 }) === true && leaseIsLive(d2, { now: 102000 }) === false);
  check("expired lease holder detected", acquireLease(d2, { ttlMs: 1000, now: 102000 }).acquired === true);
  cleanup(d.root); cleanup(d2.root);
}

// ---- child leadership race + SIGKILL takeover ----
{
  const dir = tmpBoard();
  const childCode = `
    import { acquireLease, renewLease, readLease } from ${JSON.stringify(LEASE_URL)};
    const d = { root: ${JSON.stringify(dir)} };
    const r = acquireLease(d, { ttlMs: 20000 });
    if (!r.acquired) { console.log("FOLLOWER " + JSON.stringify(r.epoch)); process.exit(0); }
    console.log("ACQUIRED " + JSON.stringify(r.owner) + " " + r.epoch);
    setInterval(() => renewLease(d, r.owner, { ttlMs: 20000 }), 10000);
  `;
  const a = runNode(childCode, { CREWBUS_HOST_ID: "race-host", CREWBUS_BOOT_ID: "race-boot" });
  await waitForLine(a, "ACQUIRED");
  const d = { root: dir };
  const r2 = acquireLease(d, { hostId: "race-host", bootId: "race-boot", ttlMs: 20000 });
  check("child leader: parent loses race", r2.acquired === false && !!r2.holder);
  const b = runNode(childCode, { CREWBUS_HOST_ID: "race-host", CREWBUS_BOOT_ID: "race-boot" });
  const bDone = await b.done;
  check("second child: follower", bDone.out.includes("FOLLOWER"));
  a.child.kill("SIGKILL");
  await a.done;
  // Same-host dead pid is immediately reclaimable (no TTL wait).
  const r3 = acquireLease(d, { hostId: "race-host", bootId: "race-boot", ttlMs: 20000 });
  check("dead same-host leader: immediate takeover + epoch increments", r3.acquired === true && r3.epoch >= 2);
  releaseLease(d, r3.owner);
  cleanup(dir);
}

// ---- two contenders steal expired lease: exactly one wins via rename ----
{
  const dir = tmpBoard();
  const d = { root: dir };
  const seed = acquireLease(d, { hostId: "dead-host", pid: 999999, ttlMs: 50, now: 1000 });
  check("seed expired foreign lease", seed.acquired);
  const racer = `
    import { acquireLease } from ${JSON.stringify(LEASE_URL)};
    const d = { root: ${JSON.stringify(dir)} };
    for (let i = 0; i < 80; i++) {
      const r = acquireLease(d, { hostId: "racer-host", ttlMs: 60000, now: 5000 });
      if (r.acquired) { console.log("WIN " + r.epoch); await new Promise((r) => setTimeout(r, 2000)); process.exit(0); }
      await new Promise((r) => setTimeout(r, 5));
    }
    console.log("LOSE");
  `;
  const p1 = runNode(racer);
  const p2 = runNode(racer);
  const [o1, o2] = await Promise.all([p1.done, p2.done]);
  const wins = [o1.out, o2.out].filter((x) => x.includes("WIN"));
  check("stale lease race: exactly one contender wins", wins.length === 1 && [o1.out, o2.out].some((x) => x.includes("LOSE")));
  if (wins.length !== 1) console.log("race debug:", JSON.stringify([o1.out, o2.out, o1.err, o2.err]));
  const won = readLease(d);
  check("stale lease race: epoch increments", won && won.epoch >= 2 && won.hostId === "racer-host");
  cleanup(dir);
}

// ---- per-scope directory lock serializes concurrent critical sections ----
{
  const dir = tmpBoard();
  const counter = path.join(dir, "counter.txt");
  fs.writeFileSync(counter, "0");
  const worker = `
    import fs from "node:fs";
    import { withDirLockSync } from ${JSON.stringify(LEASE_URL)};
    const d = { root: ${JSON.stringify(dir)}, locks: ${JSON.stringify(path.join(dir, "locks"))} };
    withDirLockSync(d, "crew:shared", () => {
      const n = Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8"));
      const end = Date.now() + 60;
      while (Date.now() < end) {}
      fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
    }, { timeoutMs: 5000, pollMs: 5 });
    console.log("DONE");
  `;
  const procs = [0, 1, 2, 3].map(() => runNode(worker));
  const results = await Promise.all(procs.map((p) => p.done));
  check("dir lock: all children finished", results.every((r) => r.code === 0 && r.out.includes("DONE")));
  check("dir lock: no lost increments", fs.readFileSync(counter, "utf8") === "4");
  check("dir lock: released after use", !fs.existsSync(dirLockPath({ root: dir, locks: path.join(dir, "locks") }, "crew:shared")));
  const h1 = acquireDirLock({ root: dir, locks: path.join(dir, "locks") }, "scope-a", { ttlMs: 5000 });
  const h2 = await acquireDirLock({ root: dir, locks: path.join(dir, "locks") }, "scope-a", { ttlMs: 5000, timeoutMs: 20, pollMs: 5 });
  check("dir lock: live holder blocks", !!h1 && h2 === null);
  check("dir lock: different scope independent", !!acquireDirLock({ root: dir, locks: path.join(dir, "locks") }, "scope-b", { ttlMs: 5000 }));
  releaseDirLock(h1);
  check("dir lock: await form works", await withDirLock({ root: dir, locks: path.join(dir, "locks") }, "scope-a", async () => 42) === 42);
  cleanup(dir);
}

if (failures) process.exit(1);
console.log("lease: all green");
