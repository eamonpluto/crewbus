// bin/lib/process.js — process identity, safe tree kill, and read-only lane
// observation helpers. Zero-dependency, side-effect-free at import time.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readJson } from "./store.js";
import { readAgent } from "./identity.js";
import { readVisible, isCheckpoint } from "./mail.js";
import { currentBootId, getHostId } from "./host.js";

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === "EPERM");
  }
}

const _startCache = new Map();
const PID_START_CACHE_MS = 60000;
export const PID_START_SKEW_MS = 120000;

export function parsePsEtime(s) {
  const m = /^(?:(\d+)-)?(\d+):(\d+)(?::(\d+))?$/.exec(String(s || "").trim());
  if (!m) return null;
  const dd = Number(m[1] || 0);
  let hh = 0, mm = 0, ss = 0;
  if (m[4] !== undefined) {
    hh = Number(m[2]);
    mm = Number(m[3]);
    ss = Number(m[4]);
  } else {
    mm = Number(m[2]);
    ss = Number(m[3]);
  }
  if (![dd, hh, mm, ss].every((n) => Number.isFinite(n) && n >= 0)) return null;
  return ((dd * 24 + hh) * 3600 + mm * 60 + ss) * 1000;
}

export function pidStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const hit = _startCache.get(pid);
  if (hit && Date.now() - hit.at < PID_START_CACHE_MS) return hit.start;
  let start = null;
  try {
    if (process.platform === "win32") {
      const out = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).StartTime.ToString('o')`], { stdio: ["ignore", "pipe", "ignore"], timeout: 15000 });
      const t = Date.parse(String(out || "").trim());
      if (!Number.isNaN(t)) start = t;
    } else {
      const out = execFileSync("ps", ["-o", "etime=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"], timeout: 15000 });
      const elapsed = parsePsEtime(out);
      if (elapsed !== null) start = Date.now() - elapsed;
    }
  } catch {}
  _startCache.set(pid, { start, at: Date.now() });
  return start;
}

export function clearPidStartCache() {
  _startCache.clear();
}

// Process identity combines pid liveness and cached start-time evidence.
export function processIdentity(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return { pid: null, alive: false, startTime: null };
  }
  const alive = pidAlive(pid);
  return { pid, alive, startTime: alive ? pidStartTime(pid) : null };
}

export function isPidStale(pid, spawnedAt) {
  if (typeof pid !== "number" || !pidAlive(pid)) return false;
  const since = spawnedAt ? Date.parse(spawnedAt) : NaN;
  if (Number.isNaN(since)) return false;
  const started = pidStartTime(pid);
  if (started === null) return false;
  return started > since + PID_START_SKEW_MS;
}

// Boot-id/host-id aware stale detection. A recorded boot id (or host id)
// that differs from the current one proves the recorded pid belongs to a
// previous boot/host, even if some unrelated process now holds the same pid.
export function processMismatch(record, opts = {}) {
  const nowHostId = opts.hostId || getHostId();
  const nowBootId = opts.bootId !== undefined ? opts.bootId : currentBootId();
  const hostMismatch = !!(record && record.hostId && record.hostId !== nowHostId);
  const bootMismatch = !!(record && record.bootId && nowBootId && record.bootId !== nowBootId);
  return { hostMismatch, bootMismatch, hostId: nowHostId, bootId: nowBootId };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Safe process-tree kill. Refuses to signal when host/boot/start-time
// identity does not match the recorded lane; verifies termination.
export async function killLaneProcess(pid, opts = {}) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return { result: "no-pid", pid: null };
  }
  const nowHostId = opts.currentHostId || opts.hostId || getHostId();
  if (opts.recordHostId && opts.recordHostId !== nowHostId) {
    return { result: "host-mismatch", pid, detail: "recorded process belongs to another host" };
  }
  const nowBootId = opts.currentBootId !== undefined ? opts.currentBootId : (opts.bootId !== undefined ? opts.bootId : currentBootId());
  const recordBootId = opts.recordBootId !== undefined ? opts.recordBootId : (opts.bootId !== undefined ? opts.bootId : undefined);
  if (recordBootId && nowBootId && recordBootId !== nowBootId) {
    return { result: "boot-mismatch", pid, detail: "pid was recorded before a reboot — not this lane" };
  }
  if (!pidAlive(pid)) return { result: "already-exited", pid };
  const startedAt = opts.startedAt || opts.spawnedAt;
  if (startedAt && isPidStale(pid, startedAt)) {
    return { result: "pid-stale", pid, detail: "pid recycled after a reboot — it is not this worker; nothing killed" };
  }
  const verify = async () => {
    for (let i = 0; i < 40; i++) {
      if (!pidAlive(pid)) return true;
      await sleep(50);
    }
    return !pidAlive(pid);
  };
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      // Launched detached: the child is its own process-group leader. Signal
      // the group first to catch harness children, then fall back to the pid.
      let groupSignaled = false;
      try {
        process.kill(-pid, "SIGTERM");
        groupSignaled = true;
      } catch {}
      if (!groupSignaled) process.kill(pid, "SIGTERM");
      let dead = false;
      for (let i = 0; i < 20 && !dead; i++) {
        await sleep(50);
        dead = !pidAlive(pid);
      }
      if (!dead) {
        try { process.kill(-pid, "SIGKILL"); } catch {}
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  } catch (e) {
    if (await verify()) return { result: "already-exited", pid };
    return { result: "kill-failed", pid, detail: String((e && e.code) || e) };
  }
  const dead = await verify();
  return dead ? { result: "killed", pid } : { result: "still-alive", pid };
}

function readSafeJson(p) {
  try { return readJson(p); } catch { return null; }
}

function boardPath(d, rel) {
  if (!rel || typeof rel !== "string") return null;
  if (path.isAbsolute(rel)) return rel;
  const root = d && (d.root || d);
  if (!root) return null;
  const resolved = path.resolve(root, rel);
  const relCheck = path.relative(path.resolve(root), resolved);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) return null;
  return resolved;
}

// Pure read-only observation of one lane for planning/status:
// process liveness + mismatch flags, non-checkpoint reply, budget/deadline,
// and log idle stats. Never mutates the board.
export function laneObservation(d, manifest, lane, runtime, nowInput) {
  const now = typeof nowInput === "number" ? nowInput : Date.now();
  const laneSpec = typeof lane === "string" ? ((manifest && manifest.workers || []).find((w) => w && w.name === lane) || { name: lane }) : (lane || {});
  const name = laneSpec.name;
  const rt = runtime || {};
  const agent = name ? readAgent(d, name) : null;
  let ws = null;
  if (name) ws = readSafeJson(path.join(d.workerSessions || path.join(d.root, "worker-sessions"), `${name}.json`));
  const pid = typeof rt.pid === "number" ? rt.pid : (agent && typeof agent.spawnedPid === "number" ? agent.spawnedPid : null);
  const record = {
    hostId: rt.hostId || (agent && agent.hostId) || null,
    bootId: rt.bootId || (agent && agent.bootId) || null,
    startedAt: rt.startedAt || (agent && agent.spawnedAt) || null,
  };
  const currentHostId = getHostId();
  const currentBoot = currentBootId();
  const hostMismatch = !!(record.hostId && record.hostId !== currentHostId);
  const bootMismatch = !!(record.bootId && currentBoot && record.bootId !== currentBoot);
  const startedAtMs = record.startedAt ? Date.parse(record.startedAt) : NaN;
  const stale = hostMismatch || bootMismatch || (pid !== null && !Number.isNaN(startedAtMs) && isPidStale(pid, record.startedAt));
  let alive = false;
  if (pid !== null && !stale) alive = pidAlive(pid);
  let reply = null;
  if (name) {
    const spawnedBy = (agent && agent.spawnedBy) || (manifest && manifest.kind === "crew" ? "orchestrator" : null);
    const briefId = laneSpec.briefId || (agent && agent.briefId);
    if (spawnedBy && briefId) {
      try {
        const rows = readVisible(d, spawnedBy).filter((m) => m.from === name && m.replyTo === briefId && !isCheckpoint(m));
        if (rows.length > 0) reply = rows[rows.length - 1];
      } catch {}
    }
  }
  const logRel = rt.logPath || laneSpec.originalLogPath || (ws && ws.logPath) || null;
  let logPath = boardPath(d, logRel);
  if (logPath && !fs.existsSync(logPath) && ws && ws.logPath) logPath = ws.logPath;
  let logIdleMs = null;
  let logSize = null;
  let logMtimeMs = null;
  if (logPath) {
    try {
      const st = fs.statSync(logPath);
      logSize = st.size;
      logMtimeMs = st.mtimeMs;
      logIdleMs = Math.max(0, now - st.mtimeMs);
    } catch {}
  }
  // Budget/deadline: wall-clock budget never freezes during provider pauses.
  const budgetTokens = rt.budgetTokens ?? laneSpec.budgetTokens ?? (agent && agent.budgetTokens);
  const budgetMinutes = rt.budgetMinutes ?? laneSpec.budgetMinutes ?? (agent && agent.budgetMinutes);
  const deadlineAt = rt.deadlineAt ?? laneSpec.deadlineAt ?? (agent && agent.deadlineAt) ?? null;
  const budgetSince = (agent && agent.budgetSince) || rt.startedAt || record.startedAt || null;
  let tokensEst = 0;
  if (logSize !== null) tokensEst = Math.floor(logSize / 4);
  const sinceMs = budgetSince ? Date.parse(budgetSince) : NaN;
  const elapsedMin = Number.isNaN(sinceMs) ? null : (now - sinceMs) / 60000;
  const overTokens = budgetTokens !== undefined && budgetTokens !== null && tokensEst > Number(budgetTokens);
  const overMinutes = budgetMinutes !== undefined && budgetMinutes !== null && elapsedMin !== null && elapsedMin > Number(budgetMinutes);
  const pastDeadline = !!(deadlineAt && now > Date.parse(deadlineAt));
  const budgetExceeded = !!(overTokens || overMinutes || pastDeadline);
  const desired = laneSpec.desired || (manifest && manifest.kind === "pool" ? "queued" : "running");
  const manifestState = manifest && manifest.state;
  const lifetime = laneSpec.lifetime || "oneshot";
  return {
    name,
    pid,
    alive,
    stale,
    bootMismatch,
    hostMismatch,
    reply: reply ? { id: reply.id, at: reply.at } : null,
    desired,
    lifetime,
    manifestState,
    terminal:
      manifestState === "stopped" || manifestState === "completed" || manifestState === "failed" ||
      desired === "stopped" || desired === "completed",
    logPath,
    logSize,
    logMtimeMs,
    logIdleMs,
    budget: {
      tokensEst,
      budgetTokens: budgetTokens ?? null,
      budgetMinutes: budgetMinutes ?? null,
      elapsedMin,
      deadlineAt,
      overTokens,
      overMinutes,
      pastDeadline,
      exceeded: budgetExceeded,
    },
  };
}
