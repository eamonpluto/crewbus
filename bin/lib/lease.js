// bin/lib/lease.js — atomic directory locks and the single-supervisor lease.
// Zero-dependency Node >= 18. Lock directories use mkdir atomicity; stealing
// an expired/dead owner happens by atomic rename so only one contender wins.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { readJson, writeJson } from "./store.js";
import { getHostId, currentBootId } from "./host.js";
import { pidAlive, pidStartTime } from "./process.js";

export const DEFAULT_DIR_LOCK_TTL_MS = 30000;
export const DEFAULT_LEASE_TTL_MS = 15000;
const PID_START_TOLERANCE_MS = 120000;

function randomToken() {
  return crypto.randomBytes(8).toString("hex");
}

function hashScope(scope) {
  return crypto.createHash("sha256").update(String(scope)).digest("hex").slice(0, 32);
}

function lockRoot(d) {
  return (d && d.locks) || path.join((d && d.root) || d, "locks");
}

export function dirLockPath(d, scope) {
  return path.join(lockRoot(d), `dlock-${hashScope(scope)}`);
}

function supervisorDir(d) {
  return (d && d.supervisor) || path.join((d && d.root) || d, "supervisor");
}

export function leaseDirPath(d) {
  return path.join(supervisorDir(d), "lease");
}

export function leaseOwnerPath(d) {
  return path.join(leaseDirPath(d), "owner.json");
}

export function leaseEpochPath(d) {
  return path.join(supervisorDir(d), "lease-epoch.json");
}

function readEpoch(d) {
  try {
    const doc = readJson(leaseEpochPath(d));
    const n = Number(doc && doc.epoch);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeEpoch(d, epoch) {
  try {
    fs.mkdirSync(supervisorDir(d), { recursive: true });
    writeJson(leaseEpochPath(d), { epoch });
  } catch {}
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin fallback */ }
  }
}

function tryReadOwner(file) {
  try {
    const doc = readJson(file);
    if (doc && typeof doc === "object") return doc;
  } catch {}
  return null;
}

function ownerStale(owner, dirStat, opts) {
  const now = opts.now;
  if (owner && owner.expiresAt) {
    const exp = Date.parse(owner.expiresAt);
    if (!Number.isNaN(exp) && exp <= now) return true;
  }
  if (!owner) {
    // Directory exists without owner.json: a creator crashed between mkdir
    // and write, or is mid-write. Only treat old empty dirs as stale.
    if (dirStat && typeof dirStat.mtimeMs === "number" && now - dirStat.mtimeMs > 1000) return true;
    return false;
  }
  const sameHost = owner.hostId && opts.hostId && owner.hostId === opts.hostId;
  if (sameHost) {
    if (owner.bootId && opts.bootId && owner.bootId !== opts.bootId) return true;
    if (typeof owner.pid === "number" && !pidAlive(owner.pid)) return true;
    if (typeof owner.pid === "number" && typeof owner.pidStartTime === "number") {
      const cur = pidStartTime(owner.pid);
      if (cur !== null && Math.abs(cur - owner.pidStartTime) > PID_START_TOLERANCE_MS) return true;
    }
  }
  return false;
}

// One non-blocking acquisition attempt for a per-scope directory lock.
export function tryAcquireDirLock(d, scope, opts = {}) {
  fs.mkdirSync(lockRoot(d), { recursive: true });
  const dir = opts.lockDir || dirLockPath(d, scope);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const hostId = opts.hostId || getHostId();
  const bootId = opts.bootId !== undefined ? opts.bootId : currentBootId();
  const ttlMs = opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_DIR_LOCK_TTL_MS;
  const ownerId = opts.ownerId || `${hostId}:${process.pid}:${randomToken()}`;
  const token = randomToken();
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.mkdirSync(dir);
      const owner = {
        ownerId,
        scope: String(scope),
        pid: process.pid,
        hostId,
        bootId: bootId || null,
        pidStartTime: opts.pidStartTime !== undefined ? opts.pidStartTime : pidStartTime(process.pid),
        token,
        acquiredAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      writeJson(path.join(dir, "owner.json"), owner);
      return {
        dir, scope: String(scope), owner,
        renew() {
          const cur = tryReadOwner(path.join(dir, "owner.json"));
          if (!cur || cur.token !== token) return false;
          const t = Date.now();
          cur.expiresAt = new Date(t + ttlMs).toISOString();
          try { writeJson(path.join(dir, "owner.json"), cur); return true; } catch { return false; }
        },
      };
    } catch (e) {
      if (!e || (e.code !== "EEXIST" && !String(e.message || "").includes("EEXIST"))) throw e;
    }
    const owner = tryReadOwner(path.join(dir, "owner.json"));
    let st = null;
    try { st = fs.statSync(dir); } catch {}
    if (!st) continue; // released concurrently
    if (!ownerStale(owner, st, { now, hostId, bootId })) return null;
    const staleDir = `${dir}.stale-${process.pid}-${randomToken()}`;
    try {
      fs.renameSync(dir, staleDir);
    } catch {
      continue; // another contender stole it
    }
    try { fs.rmSync(staleDir, { recursive: true, force: true }); } catch {}
  }
  return null;
}

export async function acquireDirLock(d, scope, opts = {}) {
  const timeoutMs = opts.timeoutMs === undefined ? 30000 : opts.timeoutMs;
  const pollMs = opts.pollMs || 25;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const h = tryAcquireDirLock(d, scope, opts);
    if (h) return h;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export function acquireDirLockSync(d, scope, opts = {}) {
  const timeoutMs = opts.timeoutMs === undefined ? 30000 : opts.timeoutMs;
  const pollMs = opts.pollMs || 25;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const h = tryAcquireDirLock(d, scope, opts);
    if (h) return h;
    if (Date.now() >= deadline) return null;
    sleepSync(pollMs);
  }
}

export function releaseDirLock(handle) {
  if (!handle || !handle.dir) return false;
  try {
    const cur = tryReadOwner(path.join(handle.dir, "owner.json"));
    if (!cur || cur.token !== handle.owner.token) return false;
    const rel = `${handle.dir}.release-${process.pid}-${randomToken()}`;
    try { fs.renameSync(handle.dir, rel); } catch { return false; }
    try { fs.rmSync(rel, { recursive: true, force: true }); } catch {}
    return true;
  } catch {
    return false;
  }
}

// Async lock wrapper. Holds the lock for the duration of fn (sync or async).
export async function withDirLock(d, scope, fn, opts = {}) {
  const handle = await acquireDirLock(d, scope, opts);
  if (!handle) {
    const e = new Error(`could not acquire lock for ${scope} within ${opts.timeoutMs === undefined ? 30000 : opts.timeoutMs}ms`);
    e.code = "ELOCKTIMEOUT";
    throw e;
  }
  try {
    return await fn(handle);
  } finally {
    releaseDirLock(handle);
  }
}

// Sync wrapper for CLI launch paths that are synchronous today.
export function withDirLockSync(d, scope, fn, opts = {}) {
  const handle = acquireDirLockSync(d, scope, opts);
  if (!handle) {
    const e = new Error(`could not acquire lock for ${scope} within ${opts.timeoutMs === undefined ? 30000 : opts.timeoutMs}ms`);
    e.code = "ELOCKTIMEOUT";
    throw e;
  }
  try {
    return fn(handle);
  } finally {
    releaseDirLock(handle);
  }
}

export function readLeaseOwnerFile(d) {
  return tryReadOwner(leaseOwnerPath(d));
}

// Read the current owner document. Corrupt/missing files are treated as no
// lease rather than crashing the supervisor.
export function readLease(d) {
  const doc = readLeaseOwnerFile(d);
  if (!doc) return null;
  if (typeof doc.ownerId !== "string" || typeof doc.pid !== "number") return null;
  if (!doc.expiresAt || Number.isNaN(Date.parse(doc.expiresAt))) return null;
  return doc;
}

// Acquire the board-level supervisor lease. Returns
// { acquired, owner, epoch, holder? }. Epoch increments on every acquired
// doc, including takeover from a stale/expired owner.
export function acquireLease(d, opts = {}) {
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const ttlMs = opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_LEASE_TTL_MS;
  const hostId = opts.hostId || getHostId();
  const bootId = opts.bootId !== undefined ? opts.bootId : currentBootId();
  const pid = opts.pid !== undefined ? opts.pid : process.pid;
  const ownerId = opts.ownerId || `${hostId}:${pid}`;
  const pidStart = opts.pidStartTime !== undefined ? opts.pidStartTime : pidStartTime(pid);
  const dir = leaseDirPath(d);
  fs.mkdirSync(supervisorDir(d), { recursive: true });
  let adoptedPrevEpoch = 0;

  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      fs.mkdirSync(dir);
      const epoch = Math.max(readEpoch(d), adoptedPrevEpoch, 0) + 1;
      const owner = {
        ownerId,
        pid,
        hostId,
        bootId: bootId || null,
        pidStartTime: pidStart === undefined ? null : pidStart,
        epoch,
        token: randomToken(),
        acquiredAt: new Date(now).toISOString(),
        renewedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      writeJson(path.join(dir, "owner.json"), owner);
      writeEpoch(d, epoch);
      return { acquired: true, owner, epoch };
    } catch (e) {
      if (!e || (e.code !== "EEXIST" && !String(e.message || "").includes("EEXIST"))) throw e;
    }
    const holder = readLeaseOwnerFile(d);
    if (holder && Number.isInteger(holder.epoch)) adoptedPrevEpoch = Math.max(adoptedPrevEpoch, holder.epoch);
    let st = null;
    try { st = fs.statSync(dir); } catch {}
    if (!st) continue;
    if (!ownerStale(holder, st, { now, hostId, bootId })) {
      return { acquired: false, owner: null, epoch: readEpoch(d), holder };
    }
    if (holder && Number.isInteger(holder.epoch)) writeEpoch(d, Math.max(readEpoch(d), holder.epoch));
    const staleDir = `${dir}.stale-${process.pid}-${randomToken()}`;
    try {
      fs.renameSync(dir, staleDir);
    } catch {
      continue;
    }
    try { fs.rmSync(staleDir, { recursive: true, force: true }); } catch {}
  }
  const holder = readLeaseOwnerFile(d);
  return { acquired: false, owner: null, epoch: readEpoch(d), holder };
}

function sameOwner(cur, owner) {
  if (!cur || !owner) return false;
  if (typeof owner === "string") return cur.ownerId === owner;
  if (cur.ownerId !== owner.ownerId) return false;
  if (owner.epoch !== undefined && cur.epoch !== owner.epoch) return false;
  if (owner.token && cur.token !== owner.token) return false;
  return true;
}

export function renewLease(d, owner, opts = {}) {
  const cur = readLeaseOwnerFile(d);
  if (!sameOwner(cur, owner)) return null;
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const ttlMs = opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_LEASE_TTL_MS;
  cur.renewedAt = new Date(now).toISOString();
  cur.expiresAt = new Date(now + ttlMs).toISOString();
  try {
    writeJson(leaseOwnerPath(d), cur);
    return cur;
  } catch {
    return null;
  }
}

export function releaseLease(d, owner) {
  const cur = readLeaseOwnerFile(d);
  if (!sameOwner(cur, owner)) return false;
  const dir = leaseDirPath(d);
  const rel = `${dir}.released-${process.pid}-${randomToken()}`;
  try {
    fs.renameSync(dir, rel);
  } catch {
    return false;
  }
  try { fs.rmSync(rel, { recursive: true, force: true }); } catch {}
  return true;
}

export function leaseIsLive(d, opts = {}) {
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const owner = readLease(d);
  if (!owner) return false;
  const exp = Date.parse(owner.expiresAt);
  if (Number.isNaN(exp) || exp <= now) return false;
  const hostId = opts.hostId || getHostId();
  if (owner.hostId && owner.hostId === hostId) {
    const bootId = opts.bootId !== undefined ? opts.bootId : currentBootId();
    if (owner.bootId && bootId && owner.bootId !== bootId) return false;
    if (typeof owner.pid === "number" && !pidAlive(owner.pid)) return false;
    if (typeof owner.pid === "number" && typeof owner.pidStartTime === "number") {
      const curStart = pidStartTime(owner.pid);
      if (curStart !== null && Math.abs(curStart - owner.pidStartTime) > PID_START_TOLERANCE_MS) return false;
    }
  }
  return true;
}

export function assertLeaseOwner(d, owner, opts = {}) {
  const cur = readLeaseOwnerFile(d);
  if (!sameOwner(cur, owner)) {
    const e = new Error("supervisor lease lost");
    e.code = "ELEASE";
    throw e;
  }
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const exp = Date.parse(cur.expiresAt);
  if (!Number.isNaN(exp) && exp <= now) {
    const e = new Error("supervisor lease expired");
    e.code = "ELEASE";
    throw e;
  }
  return cur;
}
