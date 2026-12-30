// bin/lib/crew-store.js — durable crew manifests, local runtime state, and
// the launch-run journal under .crewbus/crews/ and .crewbus/supervisor/.
// Zero-dependency, side-effect-free at import time. No secrets/env values.

import fs from "node:fs";
import path from "node:path";
import { newId, readJson, writeJson, MAX_BODY_CHARS } from "./store.js";
import {
  MANIFEST_VERSION, MANIFEST_STATES, MANIFEST_KINDS, WORKER_DESIRED_STATES,
  LANE_PHASES, RUN_PHASES, RUN_KINDS, SUPPORTED_HARNESSES, POLICY_LIMITS,
  MAX_BACKOFF_ARRAY, MAX_BACKOFF_MS, QUOTA_SCOPE_RE, DEFAULT_POLICY, defaultPolicy,
  RUNTIME_VERSION, isQuotaScopeValid,
} from "./supervisor-constants.js";
import { withDirLockSync } from "./lease.js";

const NAME_RE = /^[a-z0-9_.-]{1,40}$/;
const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_TEXT = MAX_BODY_CHARS;
const MAX_SHORT = 512;

function crewRoot(d) { return (d && d.crews) || path.join((d && d.root) || d, "crews"); }
function supRoot(d) { return (d && d.supervisor) || path.join((d && d.root) || d, "supervisor"); }

export function newCrewId() { return newId("crew"); }

function safeId(id, what = "crew") {
  if (typeof id !== "string" || !ID_RE.test(id) || id === "." || id === "..") {
    throw new Error(`invalid ${what} id`);
  }
  return id;
}

export function crewManifestPath(d, crewId) {
  return path.join(crewRoot(d), `${safeId(crewId)}.json`);
}
export function crewRuntimePath(d, crewId) {
  return path.join((d && d.supervisorRuntime) || path.join(supRoot(d), "runtime"), `${safeId(crewId)}.json`);
}
export function orchestratorRuntimePath(d) {
  return path.join((d && d.supervisorRuntime) || path.join(supRoot(d), "runtime"), "orchestrator.json");
}
export function runPath(d, runId) {
  return path.join((d && d.supervisorRuns) || path.join(supRoot(d), "runs"), `${safeId(runId, "run")}.json`);
}
export function supervisorJournalPath(d) { return path.join(supRoot(d), "journal.jsonl"); }
export function supervisorServicePath(d) { return path.join(supRoot(d), "service.json"); }
export function providerLimitsPath(d) { return path.join(supRoot(d), "provider-limits.json"); }

export function quarantineCorruptFile(filePath, now = Date.now()) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  let target = `${filePath}.corrupt-${stamp}`;
  let n = 1;
  while (fs.existsSync(target)) target = `${filePath}.corrupt-${stamp}-${n++}`;
  try {
    fs.renameSync(filePath, target);
    return target;
  } catch {
    return null;
  }
}

function isSafeBoardRel(rel) {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 1024) return false;
  if (path.isAbsolute(rel)) return false;
  const norm = path.posix.normalize(rel.replace(/\\/g, "/"));
  if (norm === ".." || norm.startsWith("../") || norm.startsWith("/")) return false;
  return true;
}

function isAbsPath(p) {
  if (typeof p !== "string" || p.length === 0 || p.length > 4096 || p.includes("\0")) return false;
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);
}

function validStringArray(arr, { maxLen, maxItems = 64, allowEmpty = true } = {}) {
  if (!Array.isArray(arr) || arr.length > maxItems) return false;
  if (!allowEmpty && arr.length === 0) return false;
  return arr.every((x) => typeof x === "string" && x.length <= (maxLen || MAX_SHORT));
}

function validatePolicy(policy, errors) {
  if (policy === undefined) return;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    errors.push("policy must be an object");
    return;
  }
  for (const k of ["managed", "autoRespawn", "resumeSession", "freshFallback", "respectProviderLimits", "quotaAutoResume"]) {
    if (policy[k] !== undefined && typeof policy[k] !== "boolean") errors.push(`policy.${k} must be boolean`);
  }
  for (const [k, bounds] of Object.entries(POLICY_LIMITS)) {
    if (policy[k] === undefined) continue;
    const v = policy[k];
    if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v) || v < bounds.min || v > bounds.max) {
      errors.push(`policy.${k} must be an integer in [${bounds.min}, ${bounds.max}]`);
    }
  }
  for (const k of ["backoffMs", "orchestratorBackoffMs", "quotaOpaqueBackoffMs"]) {
    if (policy[k] === undefined) continue;
    const arr = policy[k];
    if (!Array.isArray(arr) || arr.length === 0 || arr.length > MAX_BACKOFF_ARRAY ||
        !arr.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= MAX_BACKOFF_MS)) {
      errors.push(`policy.${k} must be a non-empty array of positive ms durations (max ${MAX_BACKOFF_ARRAY})`);
    }
  }
}

function validateSpec(spec, label, errors, { requireHarness = false } = {}) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    errors.push(`${label} must be an object`);
    return;
  }
  if (requireHarness && !spec.harness) errors.push(`${label}.harness is required`);
  if (spec.harness !== undefined && !SUPPORTED_HARNESSES.includes(spec.harness)) {
    errors.push(`${label}.harness unsupported (want ${SUPPORTED_HARNESSES.join("|")})`);
  }
  if (spec.quotaScope !== undefined && spec.quotaScope !== null && !isQuotaScopeValid(spec.quotaScope)) {
    errors.push(`${label}.quotaScope must match ${QUOTA_SCOPE_RE}`);
  }
  for (const k of ["model", "reasoning", "allowTools", "cmd", "lifetime", "branch", "worktree"]) {
    if (spec[k] === undefined || spec[k] === null) continue;
    if (typeof spec[k] !== "string" || spec[k].length > (k === "cmd" ? MAX_SHORT : MAX_SHORT)) {
      errors.push(`${label}.${k} must be a bounded string`);
    }
  }
  for (const k of ["auto", "keepEnv"]) {
    if (spec[k] !== undefined && typeof spec[k] !== "boolean") errors.push(`${label}.${k} must be boolean`);
  }
  for (const k of ["budgetTokens", "budgetMinutes", "maxTurns"]) {
    if (spec[k] !== undefined && spec[k] !== null && (typeof spec[k] !== "number" || !Number.isFinite(spec[k]) || spec[k] <= 0)) {
      errors.push(`${label}.${k} must be a positive number`);
    }
  }
  if (spec.lifetime !== undefined && spec.lifetime !== null && !["oneshot", "persistent"].includes(spec.lifetime)) {
    errors.push(`${label}.lifetime must be oneshot|persistent`);
  }
  if (spec.allowEnv !== undefined && spec.allowEnv !== null) {
    if (!validStringArray(spec.allowEnv, { maxLen: 256 })) errors.push(`${label}.allowEnv must be an array of names`);
    else if (spec.allowEnv.some((n) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) errors.push(`${label}.allowEnv entries must be env var names`);
  }
  if (spec.cwd !== undefined && spec.cwd !== null && !isAbsPath(spec.cwd)) errors.push(`${label}.cwd must be an absolute path`);
  if (spec.worktree !== undefined && spec.worktree !== null && !isAbsPath(spec.worktree)) errors.push(`${label}.worktree must be an absolute path`);
  if (spec.deadlineAt !== undefined && spec.deadlineAt !== null) {
    if (typeof spec.deadlineAt !== "string" || Number.isNaN(Date.parse(spec.deadlineAt))) errors.push(`${label}.deadlineAt must be an ISO timestamp`);
  }
  for (const k of ["promptPath", "originalLogPath"]) {
    if (spec[k] === undefined || spec[k] === null) continue;
    if (!isSafeBoardRel(spec[k])) errors.push(`${label}.${k} must be a relative path inside the board`);
  }
}

export function validateManifest(doc) {
  const errors = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, errors: ["manifest must be a JSON object"], warnings: [] };
  }
  if (doc.version !== MANIFEST_VERSION) errors.push(`unsupported manifest version ${JSON.stringify(doc.version)} (want ${MANIFEST_VERSION})`);
  if (typeof doc.id !== "string" || !ID_RE.test(doc.id)) errors.push("id is missing or invalid");
  if (!MANIFEST_KINDS.includes(doc.kind)) errors.push(`unknown kind ${JSON.stringify(doc.kind)}`);
  if (!MANIFEST_STATES.includes(doc.state)) errors.push(`unknown state ${JSON.stringify(doc.state)}`);
  for (const k of ["createdAt", "updatedAt"]) {
    if (doc[k] !== undefined && (typeof doc[k] !== "string" || Number.isNaN(Date.parse(doc[k])))) errors.push(`${k} must be an ISO timestamp`);
  }
  if (!doc.createdAt) errors.push("createdAt is required");
  if (doc.cwd !== undefined && !isAbsPath(doc.cwd)) errors.push("cwd must be an absolute path");
  if (doc.mission !== undefined && doc.mission !== null) {
    if (typeof doc.mission !== "object" || Array.isArray(doc.mission)) errors.push("mission must be an object");
    else {
      if (doc.mission.subject !== undefined && (typeof doc.mission.subject !== "string" || doc.mission.subject.length > MAX_SHORT)) errors.push("mission.subject too long");
      if (doc.mission.body !== undefined && (typeof doc.mission.body !== "string" || doc.mission.body.length > MAX_TEXT)) errors.push("mission.body too long");
      if (doc.mission.rev !== undefined && (typeof doc.mission.rev !== "string" || doc.mission.rev.length > 128)) errors.push("mission.rev invalid");
    }
  }
  validatePolicy(doc.policy, errors);
  if (doc.orchestrator !== undefined && doc.orchestrator !== null) validateSpec(doc.orchestrator, "orchestrator", errors, { requireHarness: true });
  if (!Array.isArray(doc.workers)) errors.push("workers must be an array");
  else {
    if (doc.workers.length > 200) errors.push("too many workers (max 200)");
    const seen = new Set();
    for (let i = 0; i < doc.workers.length; i++) {
      const w = doc.workers[i];
      if (!w || typeof w !== "object" || Array.isArray(w)) { errors.push(`workers[${i}] must be an object`); continue; }
      if (typeof w.name !== "string" || !NAME_RE.test(w.name)) errors.push(`workers[${i}].name invalid`);
      else if (seen.has(w.name)) errors.push(`duplicate worker name ${w.name}`);
      else seen.add(w.name);
      if (w.desired !== undefined && !WORKER_DESIRED_STATES.includes(w.desired)) errors.push(`workers[${i}].desired invalid`);
      if (w.briefId !== undefined && w.briefId !== null && (typeof w.briefId !== "string" || w.briefId.length > 128)) errors.push(`workers[${i}].briefId invalid`);
      validateSpec(w, `workers[${i}]`, errors, { requireHarness: true });
    }
  }
  if (doc.resolution !== undefined && doc.resolution !== null) {
    if (typeof doc.resolution !== "object" || Array.isArray(doc.resolution)) errors.push("resolution must be an object or null");
    else {
      for (const k of ["at", "by", "reason", "summary"]) {
        if (doc.resolution[k] !== undefined && (typeof doc.resolution[k] !== "string" || doc.resolution[k].length > MAX_TEXT)) {
          errors.push(`resolution.${k} invalid`);
        }
      }
      if (doc.resolution.at && Number.isNaN(Date.parse(doc.resolution.at))) errors.push("resolution.at must be an ISO timestamp");
    }
  }
  if (doc.kind === "pool") {
    if (doc.poolSize !== undefined && (!Number.isInteger(doc.poolSize) || doc.poolSize <= 0 || doc.poolSize > 200)) errors.push("poolSize must be a positive integer <= 200");
    if (doc.poolId !== undefined && (typeof doc.poolId !== "string" || !ID_RE.test(doc.poolId))) errors.push("poolId invalid");
    if (doc.queue !== undefined && !validStringArray(doc.queue, { maxLen: 40, maxItems: 400 })) errors.push("queue must be an array of worker names");
    if (doc.idByName !== undefined) {
      if (!doc.idByName || typeof doc.idByName !== "object" || Array.isArray(doc.idByName)) errors.push("idByName must be an object");
      else for (const v of Object.values(doc.idByName)) {
        if (typeof v !== "string" || v.length > 128) { errors.push("idByName values must be brief id strings"); break; }
      }
    }
  }
  if (doc.version === MANIFEST_VERSION && doc.id && typeof doc.id === "string" && !ID_RE.test(doc.id)) {
    // already recorded above
  }
  return { ok: errors.length === 0, errors, warnings: [] };
}

export function effectivePolicy(manifest) {
  const base = defaultPolicy();
  const p = (manifest && manifest.policy && typeof manifest.policy === "object") ? manifest.policy : {};
  const merged = { ...base, ...p };
  if (manifest && manifest.kind === "ad-hoc" && p.managed === undefined) merged.managed = false;
  if (manifest && manifest.kind !== "ad-hoc" && p.managed === undefined) merged.managed = true;
  return merged;
}

export function manifestManaged(manifest) {
  if (!manifest) return false;
  return effectivePolicy(manifest).managed === true;
}

export function normalizeManifest(doc, opts = {}) {
  const now = new Date(typeof opts.now === "number" ? opts.now : Date.now()).toISOString();
  const out = { ...doc };
  out.version = MANIFEST_VERSION;
  if (!out.id) out.id = newCrewId();
  if (!out.state) out.state = "active";
  if (!out.createdAt) out.createdAt = now;
  if (!out.updatedAt) out.updatedAt = out.createdAt;
  out.policy = effectivePolicy(out);
  if (!Array.isArray(out.workers)) out.workers = [];
  out.workers = out.workers.map((w) => {
    if (!w || typeof w !== "object") return w;
    const desired = w.desired || (out.kind === "pool" ? "queued" : "running");
    return { ...w, desired };
  });
  if (out.orchestrator === undefined) out.orchestrator = null;
  if (out.resolution === undefined) out.resolution = null;
  return out;
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function loadOneManifestFile(file, filePath, opts, warnings) {
  let doc = null;
  try {
    doc = readJson(filePath);
  } catch (e) {
    warnings.push(`corrupt manifest ${file}: ${String(e && e.message || e).slice(0, 160)}`);
    if (opts.quarantine) {
      const q = quarantineCorruptFile(filePath);
      if (q) warnings.push(`quarantined ${file} -> ${path.basename(q)}`);
    }
    return null;
  }
  const v = validateManifest(doc);
  if (!v.ok) {
    warnings.push(`invalid manifest ${file}: ${v.errors.slice(0, 3).join("; ")}`);
    if (opts.quarantine) {
      const q = quarantineCorruptFile(filePath);
      if (q) warnings.push(`quarantined ${file} -> ${path.basename(q)}`);
    }
    return null;
  }
  return normalizeManifest(doc, opts);
}

// List all manifests. Returns { manifests, warnings }.
export function loadManifests(d, opts = {}) {
  const dir = crewRoot(d);
  const warnings = [];
  const manifests = [];
  let ents = [];
  try { ents = fs.readdirSync(dir); } catch { return { manifests, warnings }; }
  ents = ents.filter((f) => f.endsWith(".json") && !f.includes(".corrupt-")).sort();
  for (const f of ents) {
    const p = path.join(dir, f);
    let st = null;
    try { st = fs.statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    const m = loadOneManifestFile(f, p, opts, warnings);
    if (m) manifests.push(m);
  }
  manifests.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id).localeCompare(String(b.id)));
  return { manifests, warnings };
}

export function listManifests(d, opts = {}) {
  return loadManifests(d, opts).manifests;
}

export function readManifest(d, crewId, opts = {}) {
  const p = crewManifestPath(d, crewId);
  if (!fs.existsSync(p)) return null;
  const warnings = [];
  const doc = loadOneManifestFile(path.basename(p), p, opts, warnings);
  if (warnings.length && opts.onWarning) for (const w of warnings) opts.onWarning(w);
  return doc;
}

export function writeManifestFile(d, manifest) {
  const p = crewManifestPath(d, manifest.id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  writeJson(p, manifest);
  return manifest;
}

export function createManifest(d, fields = {}, opts = {}) {
  const id = fields.id || newCrewId();
  const p = crewManifestPath(d, id);
  const lockScope = `crew:${id}`;
  return withDirLockSync(d, lockScope, () => {
    if (fs.existsSync(p) && !opts.overwrite) {
      const e = new Error(`manifest ${id} already exists`);
      e.code = "EEXIST";
      throw e;
    }
    const now = new Date(typeof opts.now === "number" ? opts.now : Date.now()).toISOString();
    const doc = normalizeManifest({
      ...fields,
      id,
      version: MANIFEST_VERSION,
      createdAt: fields.createdAt || now,
      updatedAt: now,
    }, opts);
    const v = validateManifest(doc);
    if (!v.ok) {
      const e = new Error(`invalid manifest: ${v.errors.join("; ")}`);
      e.code = "EINVAL";
      e.errors = v.errors;
      throw e;
    }
    writeManifestFile(d, doc);
    return doc;
  }, opts.lockOpts);
}

// Mutator receives a deep clone of the current manifest and returns the new
// doc (or null to leave unchanged). Throws ENOENT if missing.
export function updateManifest(d, crewId, mutator, opts = {}) {
  const p = crewManifestPath(d, crewId);
  const lockScope = `crew:${crewId}`;
  return withDirLockSync(d, lockScope, () => {
    const warnings = [];
    const cur = fs.existsSync(p) ? loadOneManifestFile(path.basename(p), p, { quarantine: !!opts.quarantine }, warnings) : null;
    if (!cur) {
      if (warnings.length) warnings.forEach((w) => { if (opts.onWarning) opts.onWarning(w); });
      const e = new Error(`manifest ${crewId} not found${warnings.length ? " (corrupt or invalid)" : ""}`);
      e.code = "ENOENT";
      throw e;
    }
    const draft = JSON.parse(JSON.stringify(cur));
    const nextRaw = typeof mutator === "function" ? mutator(draft) : mutator;
    if (nextRaw === null) return cur;
    const next = normalizeManifest({ ...(nextRaw || draft), id: crewId, version: MANIFEST_VERSION }, opts);
    if (!opts.keepUpdatedAt) next.updatedAt = new Date(typeof opts.now === "number" ? opts.now : Date.now()).toISOString();
    const v = validateManifest(next);
    if (!v.ok) {
      const e = new Error(`invalid manifest update: ${v.errors.join("; ")}`);
      e.code = "EINVAL";
      throw e;
    }
    writeManifestFile(d, next);
    return next;
  }, opts.lockOpts);
}

export function resolveManifest(d, crewId, resolution = {}) {
  const state = resolution.state && MANIFEST_STATES.includes(resolution.state) ? resolution.state : "completed";
  if (!["completed", "failed", "stopped", "needs_attention"].includes(state)) {
    throw new Error(`resolve state must be completed|failed|stopped|needs_attention`);
  }
  const res = {
    at: resolution.at || new Date().toISOString(),
    by: resolution.by || "operator",
    reason: resolution.reason || (state === "completed" ? "completed" : state),
    ...(resolution.summary !== undefined ? { summary: String(resolution.summary).slice(0, MAX_TEXT) } : {}),
  };
  return updateManifest(d, crewId, (m) => {
    m.state = state;
    m.resolution = res;
    return m;
  });
}

export function rearmManifest(d, crewId, opts = {}) {
  return updateManifest(d, crewId, (m) => {
    m.state = "active";
    m.resolution = null;
    const pool = m.kind === "pool";
    for (const w of m.workers || []) {
      if (w.desired === "stopped" || w.desired === "completed") w.desired = pool ? "queued" : "running";
      else if (w.desired === "queued" && !pool) w.desired = "running";
      else if (w.desired === "queued" && pool && opts.poolRunning) w.desired = "running";
    }
    if (opts.desiredWorkers && typeof opts.desiredWorkers === "object") {
      for (const w of m.workers || []) {
        if (opts.desiredWorkers[w.name]) w.desired = opts.desiredWorkers[w.name];
      }
    }
    return m;
  }, opts);
}

export function adoptManifest(d, crewId, opts = {}) {
  return updateManifest(d, crewId, (m) => {
    m.policy = effectivePolicy({ ...m, policy: { ...(m.policy || {}), managed: true } });
    m.policy.managed = true;
    if (m.state !== "active") m.state = "active";
    m.resolution = null;
    for (const w of m.workers || []) {
      if (w.desired === "stopped" && opts.resumeStopped) w.desired = m.kind === "pool" ? "queued" : "running";
      else if (w.desired === "completed" && opts.resumeCompleted) w.desired = m.kind === "pool" ? "queued" : "running";
    }
    return m;
  }, opts);
}

export function setManifestState(d, crewId, state, opts = {}) {
  if (!MANIFEST_STATES.includes(state)) throw new Error(`invalid manifest state ${state}`);
  return updateManifest(d, crewId, (m) => {
    m.state = state;
    if (state !== "active") {
      m.resolution = {
        at: new Date().toISOString(),
        by: opts.by || "operator",
        reason: opts.reason || state,
        ...(opts.summary !== undefined ? { summary: String(opts.summary).slice(0, MAX_TEXT) } : {}),
      };
    } else if (opts.clearResolution !== false) {
      m.resolution = null;
    }
    return m;
  }, opts);
}

// ---- runtime state -------------------------------------------------------

export function blankLaneRuntime(spec = {}) {
  return {
    phase: "pending",
    runId: null,
    pid: null,
    hostId: null,
    bootId: null,
    startedAt: null,
    attempts: 0,
    respawns: 0,
    consecutiveRespawns: 0,
    lastError: null,
    failureClass: null,
    nextAttemptAt: null,
    quotaScope: spec.quotaScope || null,
    quotaFailures: 0,
    quotaBlockedUntil: null,
    healthySince: null,
    sessionId: null,
    completedAt: null,
    reason: null,
    logPath: spec.originalLogPath || null,
  };
}

export function newRuntimeDoc(crewId, opts = {}) {
  return {
    version: RUNTIME_VERSION,
    crewId,
    epoch: opts.epoch || 0,
    lanes: {},
    updatedAt: new Date().toISOString(),
  };
}

function quarantineRuntime(filePath, opts, warnings) {
  warnings.push(`corrupt runtime ${path.basename(filePath)}`);
  if (opts.quarantine) {
    const q = quarantineCorruptFile(filePath);
    if (q) warnings.push(`quarantined ${path.basename(filePath)} -> ${path.basename(q)}`);
  }
}

export function readRuntime(d, crewId, opts = {}) {
  const p = crewRuntimePath(d, crewId);
  const warnings = [];
  if (!fs.existsSync(p)) return { runtime: null, warnings };
  let doc = null;
  try {
    doc = readJson(p);
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || !doc.lanes || typeof doc.lanes !== "object") throw new Error("bad runtime shape");
    if (doc.version !== undefined && doc.version !== RUNTIME_VERSION) throw new Error(`unsupported runtime version ${doc.version}`);
  } catch {
    quarantineRuntime(p, opts, warnings);
    if (opts.onWarning) warnings.forEach((w) => opts.onWarning(w));
    return { runtime: null, warnings };
  }
  const runtime = {
    ...doc,
    version: RUNTIME_VERSION,
    crewId: doc.crewId || crewId,
    epoch: Number.isInteger(doc.epoch) ? doc.epoch : 0,
    lanes: doc.lanes || {},
    updatedAt: doc.updatedAt || new Date().toISOString(),
  };
  return { runtime, warnings };
}

export function readOrchestratorRuntime(d, opts = {}) {
  const p = orchestratorRuntimePath(d);
  const warnings = [];
  if (!fs.existsSync(p)) return { runtime: null, warnings };
  let doc = null;
  try {
    doc = readJson(p);
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || !doc.lanes || typeof doc.lanes !== "object") throw new Error("bad orchestrator runtime shape");
  } catch {
    quarantineRuntime(p, opts, warnings);
    if (opts.onWarning) warnings.forEach((w) => opts.onWarning(w));
    return { runtime: null, warnings };
  }
  return {
    runtime: {
      ...doc,
      version: RUNTIME_VERSION,
      crewId: "orchestrator",
      epoch: Number.isInteger(doc.epoch) ? doc.epoch : 0,
      lanes: doc.lanes || {},
      updatedAt: doc.updatedAt || new Date().toISOString(),
    },
    warnings,
  };
}

function writeRuntimeFile(filePath, runtime) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  runtime.version = RUNTIME_VERSION;
  runtime.updatedAt = new Date().toISOString();
  writeJson(filePath, runtime);
  return runtime;
}

export function writeRuntime(d, crewId, runtime, opts = {}) {
  return withDirLockSync(d, `runtime:${crewId}`, () => {
    const doc = { ...newRuntimeDoc(crewId), ...(runtime || {}), version: RUNTIME_VERSION, crewId };
    if (opts.epoch !== undefined) doc.epoch = opts.epoch;
    return writeRuntimeFile(crewRuntimePath(d, crewId), doc);
  }, opts.lockOpts);
}

export function writeOrchestratorRuntime(d, runtime, opts = {}) {
  return withDirLockSync(d, "runtime:orchestrator", () => {
    const doc = { ...newRuntimeDoc("orchestrator"), ...(runtime || {}), version: RUNTIME_VERSION, crewId: "orchestrator" };
    if (opts.epoch !== undefined) doc.epoch = opts.epoch;
    return writeRuntimeFile(orchestratorRuntimePath(d), doc);
  }, opts.lockOpts);
}

// Merge-safe runtime update; mutator gets current lanes object and returns
// lanes or mutates them in place.
export function updateRuntime(d, crewId, mutator, opts = {}) {
  return withDirLockSync(d, `runtime:${crewId}`, () => {
    const p = crewRuntimePath(d, crewId);
    let cur = null;
    if (fs.existsSync(p)) {
      try {
        const doc = readJson(p);
        if (doc && typeof doc === "object" && doc.lanes && typeof doc.lanes === "object") {
          cur = { ...newRuntimeDoc(crewId), ...doc, version: RUNTIME_VERSION, crewId };
        }
      } catch {}
    }
    if (!cur) cur = newRuntimeDoc(crewId);
    if (!cur.lanes || typeof cur.lanes !== "object") cur.lanes = {};
    const draft = JSON.parse(JSON.stringify(cur));
    const next = typeof mutator === "function" ? mutator(draft) : mutator;
    let out = next && typeof next === "object" ? { ...draft, ...next } : draft;
    out = { ...out, version: RUNTIME_VERSION, crewId };
    if (opts.epoch !== undefined) out.epoch = opts.epoch;
    return writeRuntimeFile(p, out);
  }, opts.lockOpts);
}

export function updateOrchestratorRuntime(d, mutator, opts = {}) {
  return withDirLockSync(d, "runtime:orchestrator", () => {
    const p = orchestratorRuntimePath(d);
    let cur = null;
    if (fs.existsSync(p)) {
      try {
        const doc = readJson(p);
        if (doc && typeof doc === "object" && doc.lanes && typeof doc.lanes === "object") {
          cur = { ...newRuntimeDoc("orchestrator"), ...doc, version: RUNTIME_VERSION, crewId: "orchestrator" };
        }
      } catch {}
    }
    if (!cur) cur = newRuntimeDoc("orchestrator");
    const draft = JSON.parse(JSON.stringify(cur));
    const next = typeof mutator === "function" ? mutator(draft) : mutator;
    let out = next && typeof next === "object" ? { ...draft, ...next } : draft;
    out = { ...out, version: RUNTIME_VERSION, crewId: "orchestrator" };
    if (opts.epoch !== undefined) out.epoch = opts.epoch;
    return writeRuntimeFile(p, out);
  }, opts.lockOpts);
}

export function updateLane(d, crewId, laneName, patch, opts = {}) {
  return updateRuntime(d, crewId, (rt) => {
    const cur = rt.lanes[laneName] || blankLaneRuntime(patch || {});
    rt.lanes[laneName] = { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) };
    return rt;
  }, opts);
}

export function updateOrchestratorLane(d, patch, opts = {}) {
  return updateOrchestratorRuntime(d, (rt) => {
    const cur = rt.lanes.orchestrator || blankLaneRuntime(patch || {});
    rt.lanes.orchestrator = { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) };
    return rt;
  }, opts);
}

// Rebuild runtime from durable manifests/agents when the local runtime file
// is missing/corrupt. Attempts default to 0 as specified.
export function rebuildRuntime(d, manifest, opts = {}) {
  const rt = newRuntimeDoc(manifest ? manifest.id : "orchestrator", opts);
  if (manifest) {
    for (const w of manifest.workers || []) {
      const lane = blankLaneRuntime(w);
      lane.quotaScope = w.quotaScope || null;
      let agent = null;
      try { agent = readJson(path.join(d.agents, `${w.name}.json`)); } catch {}
      if (agent) {
        lane.pid = typeof agent.spawnedPid === "number" ? agent.spawnedPid : null;
        lane.hostId = agent.hostId || null;
        lane.bootId = agent.bootId || null;
        lane.startedAt = agent.spawnedAt || null;
        lane.phase = "pending";
      }
      if (w.desired === "stopped") { lane.phase = "stopped"; }
      if (w.desired === "completed") { lane.phase = "completed"; }
      rt.lanes[w.name] = lane;
    }
  } else {
    const lane = blankLaneRuntime();
    lane.phase = "pending";
    rt.lanes.orchestrator = lane;
  }
  rt.rebuilt = true;
  return rt;
}

export function ensureRuntime(d, manifest, opts = {}) {
  const r = readRuntime(d, manifest.id, opts);
  if (r.runtime) return r.runtime;
  const rebuilt = rebuildRuntime(d, manifest, opts);
  return opts.write === false ? rebuilt : writeRuntime(d, manifest.id, rebuilt, opts);
}

export function ensureOrchestratorRuntime(d, opts = {}) {
  const r = readOrchestratorRuntime(d, opts);
  if (r.runtime) return r.runtime;
  const rebuilt = rebuildRuntime(d, null, opts);
  return opts.write === false ? rebuilt : writeOrchestratorRuntime(d, rebuilt, opts);
}

// ---- run journal ---------------------------------------------------------

export function writeRunIntent(d, rec) {
  if (!rec || typeof rec !== "object") throw new Error("run record required");
  const runId = rec.runId || newId("run");
  if (!ID_RE.test(runId)) throw new Error("invalid runId");
  if (!rec.crewId || typeof rec.crewId !== "string") throw new Error("run record requires crewId");
  if (!rec.lane || typeof rec.lane !== "string") throw new Error("run record requires lane");
  const kind = RUN_KINDS.includes(rec.kind) ? rec.kind : "worker";
  const doc = {
    version: 1,
    runId,
    crewId: rec.crewId,
    lane: rec.lane,
    kind,
    attempt: Number.isInteger(rec.attempt) ? rec.attempt : 1,
    phase: "intent",
    requestedAt: rec.requestedAt || new Date().toISOString(),
    completedAt: null,
    pid: null,
    hostId: rec.hostId || null,
    bootId: rec.bootId || null,
    error: null,
    failureClass: null,
    providerScope: rec.providerScope || rec.quotaScope || null,
    quotaScope: rec.quotaScope || rec.providerScope || null,
    resetAt: null,
    promptPath: rec.promptPath || null,
    logPath: rec.logPath || null,
    launchSpec: rec.launchSpec || null,
  };
  fs.mkdirSync(UserRunsDir(d), { recursive: true });
  writeJson(runPath(d, runId), doc);
  return doc;
}

function UserRunsDir(d) {
  return (d && d.supervisorRuns) || path.join(supRoot(d), "runs");
}

export function readRun(d, runId) {
  try {
    const doc = readJson(runPath(d, runId));
    if (doc && typeof doc === "object" && doc.runId) return doc;
  } catch {}
  return null;
}

export function finishRun(d, runId, patch = {}) {
  const p = runPath(d, runId);
  let cur = readRun(d, runId);
  if (!cur) cur = { runId, phase: "intent", requestedAt: new Date().toISOString() };
  const next = {
    ...cur,
    ...patch,
    version: 1,
    runId,
    completedAt: patch.completedAt !== undefined ? patch.completedAt : new Date().toISOString(),
  };
  if (!RUN_PHASES.includes(next.phase)) next.phase = patch.error ? "failed" : "spawned";
  fs.mkdirSync(path.dirname(p), { recursive: true });
  writeJson(p, next);
  return next;
}

export function writeRunResult(d, runId, patch = {}) {
  return finishRun(d, runId, { phase: patch.error ? "failed" : "spawned", ...patch });
}

export function listRuns(d, opts = {}) {
  const dir = UserRunsDir(d);
  const warnings = [];
  let ents = [];
  try { ents = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.includes(".corrupt-")).sort(); } catch { return { runs: [], warnings }; }
  const runs = [];
  for (const f of ents) {
    const p = path.join(dir, f);
    try {
      const doc = readJson(p);
      if (doc && typeof doc === "object" && doc.runId) runs.push(doc);
      else {
        warnings.push(`invalid run record ${f}`);
        if (opts.quarantine) quarantineCorruptFile(p);
      }
    } catch {
      warnings.push(`corrupt run record ${f}`);
      if (opts.quarantine) quarantineCorruptFile(p);
    }
  }
  runs.sort((a, b) => String(a.requestedAt || "").localeCompare(String(b.requestedAt || "")));
  return { runs, warnings };
}

export function getUnresolvedRunIntents(d, opts = {}) {
  const { runs } = listRuns(d, opts);
  return runs.filter((r) => r.phase === "intent" || r.phase === "uncertain");
}

export function pruneRunJournal(d, opts = {}) {
  const dir = UserRunsDir(d);
  const keep = opts.keep > 0 ? opts.keep : 500;
  let ents = [];
  try { ents = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return 0; }
  if (ents.length <= keep) return 0;
  const docs = ents.map((f) => {
    const p = path.join(dir, f);
    let t = 0;
    try { t = fs.statSync(p).mtimeMs; } catch {}
    return { f, p, t };
  }).sort((a, b) => b.t - a.t);
  let removed = 0;
  for (const item of docs.slice(keep)) {
    let doc = null;
    try { doc = readJson(item.p); } catch {}
    // Never prune unresolved intents: they drive uncertain-state recovery.
    if (doc && (doc.phase === "intent" || doc.phase === "uncertain")) continue;
    try { fs.rmSync(item.p, { force: true }); removed++; } catch {}
  }
  return removed;
}

// ---- orchestrator desired state -----------------------------------------

export function activeManagedManifests(manifests, opts = {}) {
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  return (Array.isArray(manifests) ? manifests : []).filter((m) => {
    if (!m || m.state !== "active") return false;
    if (!manifestManaged(m)) return false;
    if (opts.orchestratedOnly && !m.orchestrator) return false;
    return true;
  });
}

export function orchestratorBudgetExhausted(runtime) {
  const lane = runtime && runtime.lanes && runtime.lanes.orchestrator;
  if (!lane) return false;
  if (lane.phase === "exhausted" && /budget|deadline|deleted/i.test(String(lane.reason || "exhausted"))) return true;
  if (lane.budgetExhausted === true) return true;
  if (lane.phase === "exhausted" && lane.reason === "budget") return true;
  return false;
}

// Derive board-level orchestrator desired state from active managed manifests
// and the orchestrator runtime override. Pure.
export function deriveOrchestratorDesired({ manifests, orchestratorRuntime, now } = {}) {
  const list = Array.isArray(manifests) ? manifests : [];
  const rt = orchestratorRuntime || null;
  const orchestrated = activeManagedManifests(list, { now }).filter((m) => m.orchestrator && typeof m.orchestrator === "object");
  const crewIds = orchestrated.map((m) => m.id);
  const lane = rt && rt.lanes && rt.lanes.orchestrator;
  if (rt && (rt.desired === "stopped" || rt.desiredStopped === true || (lane && lane.desired === "stopped" && lane.stoppedByOperator === true))) {
    return { desired: false, reason: "operator-stop", spec: null, crewIds, sourceCrewId: null, primaryCrewId: crewIds[0] || null };
  }
  if (orchestrated.length === 0) {
    return { desired: false, reason: "no-active-crews", spec: null, crewIds, sourceCrewId: null, primaryCrewId: null };
  }
  if (orchestratorBudgetExhausted(rt)) {
    const src = orchestrated[0];
    return { desired: false, reason: "budget", spec: src.orchestrator, crewIds, sourceCrewId: src.id, primaryCrewId: src.id };
  }
  // Earliest active manifest with an orchestrator spec wins when runtime has
  // no persisted boot spec.
  const sorted = orchestrated.slice().sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id).localeCompare(String(b.id)));
  const src = sorted[0];
  return {
    desired: true,
    reason: "active-crews",
    spec: src.orchestrator,
    sourceCrewId: src.id,
    primaryCrewId: src.id,
    crewIds,
    crews: sorted,
  };
}

export function hasActiveCrews(manifests) {
  return (manifests || []).some((m) => m && m.state === "active" && manifestManaged(m));
}

export function findWorkerManifest(manifests, workerName) {
  for (const m of manifests || []) {
    if (!m || !Array.isArray(m.workers)) continue;
    const w = m.workers.find((x) => x && x.name === workerName);
    if (w) return { manifest: m, worker: w };
  }
  return null;
}

export function emitWarning(onWarning, msg) {
  if (typeof onWarning === "function") onWarning(msg);
}
