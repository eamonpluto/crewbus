// bin/lib/host.js — stable installation identity, OS boot identity, and run ids.
// Zero-dependency, side-effect-free at import time. Used by manifests,
// runtime state, leases, and process-identity checks.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

let _bootCache = { read: false, value: null };
let _hostFallback = null;

export function hostIdPath() {
  return path.join(os.homedir(), ".crewbus", "host-id");
}

// Persistent random installation id. Created atomically (exclusive create)
// so concurrent CLI/supervisor processes agree on one id.
export function getHostId(opts = {}) {
  const envOverride = opts.env || process.env;
  if (envOverride && typeof envOverride.CREWBUS_HOST_ID === "string" && envOverride.CREWBUS_HOST_ID.trim()) {
    return envOverride.CREWBUS_HOST_ID.trim();
  }
  const p = opts.path || hostIdPath();
  try {
    const existing = fs.readFileSync(p, "utf8").trim();
    if (existing) return existing;
  } catch {}
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const fresh = typeof opts.newId === "function" ? opts.newId() : crypto.randomUUID();
    try {
      fs.writeFileSync(p, fresh + "\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
      return fresh;
    } catch (e) {
      if (e && (e.code === "EEXIST" || String(e.message || "").includes("EEXIST"))) {
        const again = fs.readFileSync(p, "utf8").trim();
        if (again) return again;
      }
      throw e;
    }
  } catch {
    // Last-resort per-process id (never crashes a launch just for bookkeeping).
    if (!_hostFallback) _hostFallback = crypto.randomUUID();
    return _hostFallback;
  }
}

function probeBootId() {
  try {
    if (process.platform === "linux") {
      const raw = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return raw || null;
    }
    if (process.platform === "darwin") {
      const out = String(execFileSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }) || "").trim();
      const m = /sec\s*=\s*(\d+)/.exec(out);
      return m ? `mac:${m[1]}` : null;
    }
    if (process.platform === "win32") {
      const out = String(execFileSync("powershell", ["-NoProfile", "-Command", "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000 }) || "").trim();
      return out ? `win:${out}` : null;
    }
  } catch {}
  return null;
}

// Cached OS boot id string (Linux boot_id, macOS boot time, Windows last boot
// time), or null when the platform/probe is unavailable. Never throws.
export function currentBootId(opts = {}) {
  if (opts && opts.refresh) _bootCache = { read: false, value: null };
  if (_bootCache.read) return _bootCache.value;
  const envOverride = opts && opts.env ? opts.env.CREWBUS_BOOT_ID : process.env.CREWBUS_BOOT_ID;
  const value = typeof envOverride === "string" && envOverride.trim()
    ? envOverride.trim()
    : probeBootId();
  _bootCache = { read: true, value };
  return value;
}

export function clearBootIdCache() {
  _bootCache = { read: false, value: null };
}

export function newRunId() {
  const t = new Date();
  const stamp =
    String(t.getUTCFullYear()).slice(2) +
    String(t.getUTCMonth() + 1).padStart(2, "0") +
    String(t.getUTCDate()).padStart(2, "0") +
    "-" +
    String(t.getUTCHours()).padStart(2, "0") +
    String(t.getUTCMinutes()).padStart(2, "0") +
    String(t.getUTCSeconds()).padStart(2, "0");
  return `run-${stamp}-${crypto.randomBytes(4).toString("hex")}`;
}
