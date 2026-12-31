// bin/lib/provider-limits.js — shared local provider-scope pause store,
// scope resolution, deterministic jitter, and per-lane quota transitions.
// Pause state is LOCAL ONLY: never synced, exported, or backed up, and it
// never contains raw logs or credentials. Zero-dependency Node >= 18.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { readJson, writeJson } from "./store.js";
import {
  PROVIDER_LIMITS_VERSION, PROVIDER_LIMITS_MAX_BYTES, QUOTA_SCOPE_RE,
  HARNESS_DEFAULT_SCOPE, SUPPORTED_HARNESSES, SCOPE_STATES, defaultPolicy,
  isQuotaScopeValid,
} from "./supervisor-constants.js";
import { providerLimitsPath, quarantineCorruptFile } from "./crew-store.js";
import { withDirLockSync } from "./lease.js";
import { sanitizeProviderMessage } from "./provider-errors.js";

const DEFAULT_MAX_WAIT_MS = 604800000;

function supDir(d) {
  return (d && d.supervisor) || path.join((d && d.root) || d, "supervisor");
}

function scopeLockKey(scope) {
  return `provider:${scope}`;
}

function hashScope(scope) {
  return crypto.createHash("sha256").update(String(scope)).digest("hex").slice(0, 32);
}

export function providerScopeLockName(scope) {
  if (!isQuotaScopeValid(scope)) throw new Error("invalid provider scope");
  return `provider-${hashScope(scope)}`;
}

export function providerScopeLockPath(d, scope) {
  const name = providerScopeLockName(scope);
  const locks = (d && d.locks) || path.join((d && d.root) || d, "locks");
  return path.join(locks, name);
}

// ---- scope resolution ----------------------------------------------------

export function resolveQuotaScope(spec = {}) {
  const explicit = spec && spec.quotaScope !== undefined ? spec.quotaScope : undefined;
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    if (!isQuotaScopeValid(explicit)) {
      throw new Error("quotaScope must match [a-z0-9._:-]{1,64}");
    }
    return explicit;
  }
  const harness = String((spec && spec.harness) || "").toLowerCase();
  if (harness && Object.prototype.hasOwnProperty.call(HARNESS_DEFAULT_SCOPE, harness)) {
    return HARNESS_DEFAULT_SCOPE[harness];
  }
  // Model-agnostic harnesses (opencode) and unknown drivers: use the model
  // provider prefix, else harness:<driver>.
  const model = typeof (spec && spec.model) === "string" ? spec.model.trim() : "";
  const slash = model.indexOf("/");
  if (slash > 0) {
    const prefix = model.slice(0, slash).toLowerCase().replace(/[^a-z0-9._:-]/g, "-").slice(0, 64);
    if (prefix && QUOTA_SCOPE_RE.test(prefix)) return prefix;
  }
  const driver = (harness || "unknown").toLowerCase().replace(/[^a-z0-9._:-]/g, "-").slice(0, 40) || "unknown";
  return `harness:${driver}`;
}

// Stable jitter in [0, maxMs] derived from scope+lane+reset time.
export function deterministicJitter(scope, lane, resetAt, maxMs = 60000) {
  const max = Number.isFinite(maxMs) && maxMs > 0 ? Math.floor(maxMs) : 0;
  if (max <= 0) return 0;
  const resetStr = typeof resetAt === "number" ? (Number.isFinite(resetAt) ? new Date(resetAt).toISOString() : "nan") : String(resetAt ?? "");
  const h = crypto.createHash("sha256").update(`${scope}\n${lane}\n${resetStr}`).digest();
  const n = h.readUInt32BE(0);
  return n % (max + 1);
}

// ---- file load/validation ------------------------------------------------

function blankDoc(now = Date.now()) {
  return { version: PROVIDER_LIMITS_VERSION, updatedAt: new Date(now).toISOString(), scopes: {} };
}

function validIso(v) {
  return typeof v === "string" && !Number.isNaN(Date.parse(v));
}

function sanitizeScopeEntry(scope, raw, now, maxWaitMs, warnings) {
  if (!isQuotaScopeValid(scope)) {
    warnings.push(`ignoring invalid provider scope key in provider-limits.json`);
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push(`ignoring invalid scope entry for ${scope}`);
    return null;
  }
  if (!SCOPE_STATES.includes(raw.state)) {
    warnings.push(`ignoring invalid state for provider scope ${scope}`);
    return null;
  }
  let pausedUntil = raw.pausedUntil ?? null;
  if (pausedUntil !== null && !validIso(pausedUntil)) {
    warnings.push(`invalid pausedUntil for provider scope ${scope}; clearing pause time`);
    pausedUntil = null;
  }
  let reasons = { reason: typeof raw.reason === "string" ? sanitizeProviderMessage(raw.reason, 80) : "usage_limit" };
  let state = raw.state;
  // Long-future automatic pause (clock jump/corrupt write) becomes a manual
  // block reset_too_far instead of an unbounded silent wait.
  if (state === "auto_paused" && pausedUntil) {
    const until = Date.parse(pausedUntil);
    if (until - now > maxWaitMs) {
      state = "manual_block";
      reasons.reason = "reset_too_far";
      warnings.push(`provider scope ${scope} pause beyond maxQuotaWaitMs; treated as reset_too_far manual block`);
    }
  }
  const failures = Number.isInteger(raw.failures) && raw.failures >= 0 ? raw.failures : 0;
  let lastFailure = null;
  if (raw.lastFailure && typeof raw.lastFailure === "object" && !Array.isArray(raw.lastFailure)) {
    const lf = raw.lastFailure;
    lastFailure = {
      at: validIso(lf.at) ? lf.at : new Date(now).toISOString(),
      lane: typeof lf.lane === "string" ? lf.lane.slice(0, 80) : null,
      runId: typeof lf.runId === "string" ? lf.runId.slice(0, 128) : null,
      class: typeof lf.class === "string" ? lf.class.slice(0, 64) : "usage_limit",
      ...(typeof lf.code === "string" && lf.code ? { code: sanitizeProviderMessage(lf.code, 120) } : {}),
      ...(typeof lf.message === "string" && lf.message ? { message: sanitizeProviderMessage(lf.message, 500) } : {}),
      ...(validIso(lf.resetAt) ? { resetAt: lf.resetAt } : {}),
    };
  }
  return {
    state,
    pausedUntil,
    reason: reasons.reason,
    resetSource: typeof raw.resetSource === "string" ? raw.resetSource.slice(0, 32) : null,
    manualRequired: state === "manual_block" ? true : raw.manualRequired === true,
    failures,
    ...(lastFailure ? { lastFailure } : {}),
  };
}

function normalizeDoc(raw, now, maxWaitMs, warnings) {
  const doc = blankDoc(now);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("provider-limits.json has invalid shape; treating as empty");
    return doc;
  }
  if (raw.version !== undefined && raw.version !== PROVIDER_LIMITS_VERSION) {
    warnings.push(`provider-limits.json unsupported version ${JSON.stringify(raw.version)}; treating as empty`);
    return doc;
  }
  if (!raw.scopes || typeof raw.scopes !== "object" || Array.isArray(raw.scopes)) {
    warnings.push("provider-limits.json missing scopes object");
    return doc;
  }
  const count = Object.keys(raw.scopes).length;
  if (count > 2000) {
    warnings.push("provider-limits.json has too many scopes; ignoring extra entries");
  }
  let n = 0;
  for (const [scope, entry] of Object.entries(raw.scopes)) {
    if (n++ >= 2000) break;
    const clean = sanitizeScopeEntry(scope, entry, now, maxWaitMs, warnings);
    if (clean) doc.scopes[scope] = clean;
  }
  return doc;
}

function maxWaitFromOpts(opts) {
  const v = opts && opts.maxQuotaWaitMs;
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_WAIT_MS;
}

// Read the pause store. Returns { doc, warnings, corrupt, quarantined }.
// Corrupt/oversized files are quarantined by default (opts.quarantine=false
// to avoid mutation for read-only commands) and treated as no pause.
export function readProviderLimitsDetailed(d, opts = {}) {
  const p = providerLimitsPath(d);
  const warnings = [];
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const maxWaitMs = maxWaitFromOpts(opts);
  let rawText;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return { doc: blankDoc(now), warnings, corrupt: false, quarantined: false };
    if (st.size > PROVIDER_LIMITS_MAX_BYTES) {
      warnings.push(`provider-limits.json oversized (${st.size} bytes); quarantined and treated as no pause`);
      let quarantined = false;
      if (opts.quarantine) {
        const q = quarantineCorruptFile(p, now);
        quarantined = !!q;
      }
      return { doc: blankDoc(now), warnings, corrupt: true, quarantined };
    }
    rawText = fs.readFileSync(p, "utf8");
  } catch (e) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) {
      return { doc: blankDoc(now), warnings, corrupt: false, quarantined: false };
    }
    warnings.push(`could not read provider-limits.json: ${String(e && e.code || e).slice(0, 120)}`);
    return { doc: blankDoc(now), warnings, corrupt: true, quarantined: false };
  }
  let raw = null;
  try {
    raw = JSON.parse(rawText);
  } catch {
    warnings.push("provider-limits.json corrupt JSON; treated as no pause");
    let quarantined = false;
    if (opts.quarantine) {
      const q = quarantineCorruptFile(p, now);
      quarantined = !!q;
    }
    return { doc: blankDoc(now), warnings, corrupt: true, quarantined };
  }
  const doc = normalizeDoc(raw, now, maxWaitMs, warnings);
  return { doc, warnings, corrupt: false, quarantined: false };
}

export function readProviderLimits(d, opts = {}) {
  return readProviderLimitsDetailed(d, opts).doc;
}

export function withProviderLimitLock(d, scope, fn, opts = {}) {
  if (!isQuotaScopeValid(scope)) {
    const e = new Error("invalid provider scope");
    e.code = "EINVAL";
    throw e;
  }
  // Per-scope lock serializes same-scope updates; the short global file lock
  // prevents lost read-modify-write updates across different scopes. Lock
  // order is always scope -> file (launch paths only take scope/lane locks
  // and read the pause file without blocking).
  const locks = (d && d.locks) || path.join((d && d.root) || d, "locks");
  const scopeLockDir = providerScopeLockPath(d, scope);
  const fileLockDir = path.join(locks, "provider-file");
  return withDirLockSync(d, scopeLockKey(scope), () => {
    const inner = { ...opts, lockDir: fileLockDir };
    return withDirLockSync(d, "provider-limits-file", fn, inner);
  }, { ...opts, lockDir: scopeLockDir });
}

function writeLimitsDoc(d, doc, now = Date.now()) {
  const p = providerLimitsPath(d);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  doc.version = PROVIDER_LIMITS_VERSION;
  doc.updatedAt = new Date(now).toISOString();
  // Final guard: sanitize/revalidate before persisting.
  const warnings = [];
  const clean = normalizeDoc(doc, now, DEFAULT_MAX_WAIT_MS, warnings);
  // Keep original max-Wait already validated entries as-is.
  writeJson(p, clean);
  return clean;
}

// ---- merge / query -------------------------------------------------------

export function mergeProviderLimitFailure(d, event = {}, opts = {}) {
  const scope = event.scope;
  if (!isQuotaScopeValid(scope)) throw new Error("invalid provider scope");
  const now = typeof opts.now === "number" ? opts.now : (typeof event.now === "number" ? event.now : Date.now());
  const maxWaitMs = maxWaitFromOpts(opts);
  return withProviderLimitLock(d, scope, () => {
    const { doc, warnings } = readProviderLimitsDetailed(d, { now, maxQuotaWaitMs: maxWaitMs, quarantine: opts.quarantine !== false });
    const existing = doc.scopes[scope] || null;
    const at = validIso(event.at) ? event.at : new Date(now).toISOString();
    const next = nextScopeEntry(existing, event, now, at);
    doc.scopes[scope] = next;
    const persisted = writeLimitsDoc(d, doc, now);
    return { scope, entry: persisted.scopes[scope], warnings };
  }, opts.lockOpts);
}

function nextScopeEntry(existing, event, now, at) {
  const cls = event.class || event.reason || "usage_limit";
  const failure = {
    at,
    lane: event.lane || null,
    runId: event.runId || null,
    class: cls,
    ...(event.code ? { code: sanitizeProviderMessage(event.code, 120) } : {}),
    ...(event.message ? { message: sanitizeProviderMessage(event.message, 500) } : {}),
    ...(validIso(event.resetAt) ? { resetAt: event.resetAt } : {}),
  };
  const eventState = SCOPE_STATES.includes(event.state)
    ? event.state
    : (event.manualRequired || cls === "quota_exhausted" ? "manual_block" : "auto_paused");
  let eventPausedUntil = validIso(event.pausedUntil) ? event.pausedUntil : (validIso(event.resetAt) ? event.resetAt : null);
  if (eventPausedUntil && Number.isNaN(Date.parse(eventPausedUntil))) eventPausedUntil = null;

  const failedEvent = cls === "usage_limit" || cls === "quota_exhausted";
  const inc = failedEvent ? (Number.isInteger(event.failuresDelta) ? event.failuresDelta : 1) : 0;

  if (!existing) {
    return {
      state: eventState,
      pausedUntil: eventPausedUntil,
      reason: String(event.reason || cls).slice(0, 80),
      resetSource: event.resetSource || null,
      manualRequired: eventState === "manual_block",
      failures: Math.max(0, inc),
      lastFailure: failure,
    };
  }
  const existingActiveManual = existing.state === "manual_block";
  const existingExpired = existing.state === "auto_paused" && existing.pausedUntil && Date.parse(existing.pausedUntil) <= now;
  const base = existingExpired ? null : existing;

  let state = eventState;
  let reason = String(event.reason || cls).slice(0, 80);
  let pausedUntil = eventPausedUntil;
  let resetSource = event.resetSource || null;
  if (existingActiveManual) {
    // Automatic events never clear a manual block.
    state = "manual_block";
    reason = existing.reason || "manual_block";
    pausedUntil = maxIso(existing.pausedUntil, eventPausedUntil);
    resetSource = existing.resetSource || resetSource;
  } else if (base) {
    if (eventState === "manual_block") {
      state = "manual_block";
      pausedUntil = maxIso(existing.pausedUntil, eventPausedUntil);
    } else {
      state = "auto_paused";
      const existingUntil = existing.pausedUntil;
      if (existingUntil && eventPausedUntil && Date.parse(existingUntil) > Date.parse(eventPausedUntil)) {
        // Shorter new reset never shortens existing pause.
        pausedUntil = existingUntil;
        reason = existing.reason || reason;
        resetSource = existing.resetSource || resetSource;
      } else {
        pausedUntil = eventPausedUntil || existingUntil;
      }
    }
  }
  return {
    state,
    pausedUntil: pausedUntil || null,
    reason,
    resetSource,
    manualRequired: state === "manual_block",
    failures: (existing.failures || 0) + inc,
    lastFailure: failure,
  };
}

// Pure in-memory equivalent of mergeProviderLimitFailure for planner use.
export function applyPauseEvent(existing, event, now = Date.now()) {
  const at = validIso(event && event.at) ? event.at : new Date(now).toISOString();
  return nextScopeEntry(existing || null, event || {}, now, at);
}

function maxIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

// Returns active pause entry for a scope or null. Expired automatic pauses
// are ignored; manual blocks never expire. Long-future automatic pauses are
// treated as reset_too_far manual blocks in memory.
export function scopePause(d, scope, nowInput, opts = {}) {
  if (!isQuotaScopeValid(scope)) return null;
  const now = typeof nowInput === "number" ? nowInput : Date.now();
  const maxWaitMs = maxWaitFromOpts(opts);
  const { doc } = readProviderLimitsDetailed(d, { now, maxQuotaWaitMs: maxWaitMs, quarantine: false });
  const e = doc.scopes[scope];
  if (!e) return null;
  if (e.state === "manual_block" || e.manualRequired === true) {
    return { ...e, scope, active: true, manual: true };
  }
  if (!e.pausedUntil) return { ...e, scope, active: true, manual: false };
  const until = Date.parse(e.pausedUntil);
  if (Number.isNaN(until) || until <= now) return null;
  if (until - now > maxWaitMs) {
    return { ...e, scope, state: "manual_block", manual: true, manualRequired: true, reason: "reset_too_far", active: true };
  }
  return { ...e, scope, active: true, manual: false };
}

export function isScopePaused(d, scope, nowInput, opts = {}) {
  return !!scopePause(d, scope, nowInput, opts);
}

// Prune expired automatic pauses (persisting only when something changed).
export function pruneExpiredLimits(d, opts = {}) {
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const maxWaitMs = maxWaitFromOpts(opts);
  const first = readProviderLimitsDetailed(d, { now, maxQuotaWaitMs: maxWaitMs, quarantine: false });
  if (first.corrupt) return { changed: false, pruned: [], doc: first.doc };
  const toPrune = Object.entries(first.doc.scopes)
    .filter(([, e]) => {
      if (e.state === "manual_block" || e.manualRequired) return false;
      if (!e.pausedUntil) return false;
      const until = Date.parse(e.pausedUntil);
      return !Number.isNaN(until) && until <= now;
    })
    .map(([s]) => s);
  if (toPrune.length === 0) return { changed: false, pruned: [], doc: first.doc };
  for (const scope of toPrune) {
    withProviderLimitLock(d, scope, () => {
      const { doc } = readProviderLimitsDetailed(d, { now, maxQuotaWaitMs: maxWaitMs, quarantine: false });
      const e = doc.scopes[scope];
      if (e && e.state === "auto_paused" && !e.manualRequired) {
        const until = Date.parse(e.pausedUntil || "");
        if (!Number.isNaN(until) && until <= now) {
          delete doc.scopes[scope];
          writeLimitsDoc(d, doc, now);
        }
      }
    }, opts.lockOpts);
  }
  return { changed: true, pruned: toPrune, doc: readProviderLimits(d, { now, maxQuotaWaitMs: maxWaitMs }) };
}

export function clearProviderLimit(d, scope, opts = {}) {
  if (!isQuotaScopeValid(scope)) {
    const e = new Error("invalid provider scope");
    e.code = "EINVAL";
    throw e;
  }
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  return withProviderLimitLock(d, scope, () => {
    const { doc } = readProviderLimitsDetailed(d, { now, quarantine: false });
    const previous = doc.scopes[scope] || null;
    if (previous) {
      delete doc.scopes[scope];
      writeLimitsDoc(d, doc, now);
    }
    return { scope, cleared: !!previous, previous, by: opts.by || "operator", reason: opts.reason || null };
  }, opts.lockOpts);
}

export function listProviderLimits(d, opts = {}) {
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const maxWaitMs = maxWaitFromOpts(opts);
  const { doc, warnings, corrupt } = readProviderLimitsDetailed(d, { now, maxQuotaWaitMs: maxWaitMs, quarantine: false });
  const list = [];
  for (const [scope, e] of Object.entries(doc.scopes)) {
    let state = e.state;
    let manualRequired = e.manualRequired === true;
    let reason = e.reason;
    let expired = false;
    if (state === "auto_paused") {
      const until = e.pausedUntil ? Date.parse(e.pausedUntil) : NaN;
      if (Number.isNaN(until) || until <= now) {
        expired = true;
        state = "expired";
      } else if (until - now > maxWaitMs) {
        state = "manual_block";
        manualRequired = true;
        reason = "reset_too_far";
      }
    }
    list.push({
      scope,
      state,
      pausedUntil: e.pausedUntil || null,
      expired,
      reason,
      resetSource: e.resetSource || null,
      manualRequired,
      failures: e.failures || 0,
      ...(e.lastFailure ? { lastFailure: { ...e.lastFailure } } : {}),
    });
  }
  list.sort((a, b) => a.scope.localeCompare(b.scope));
  return { scopes: list, warnings, corrupt };
}

export function blockedLanesForScope(manifests, runtimes, scopeFilter, nowInput) {
  const now = typeof nowInput === "number" ? nowInput : Date.now();
  const blocked = [];
  const rtList = Array.isArray(runtimes) ? runtimes : (runtimes ? [runtimes] : []);
  for (const rt of rtList) {
    if (!rt || !rt.lanes) continue;
    for (const [lane, st] of Object.entries(rt.lanes)) {
      if (!st || st.phase !== "quota_blocked") continue;
      if (scopeFilter && st.quotaScope !== scopeFilter) continue;
      blocked.push({
        crewId: rt.crewId || null,
        lane,
        quotaScope: st.quotaScope || null,
        quotaFailures: st.quotaFailures || 0,
        quotaBlockedUntil: st.quotaBlockedUntil || null,
        nextAttemptAt: st.nextAttemptAt || null,
        expired: st.nextAttemptAt ? Date.parse(st.nextAttemptAt) <= now : false,
      });
    }
  }
  return blocked;
}

// ---- per-lane failure scheduling ----------------------------------------

// quotaFailureTransition computes the next lane runtime patch and shared
// pause event for a dead lane classified with a provider failure.
// Returns { outcome, lanePatch, pauseEvent } where outcome is one of
// "quota_blocked" | "needs_attention" | "bypass".
export function quotaFailureTransition(input = {}) {
  const {
    laneState = {}, policy: rawPolicy = {}, lane = "worker", scope = null,
    failure = {}, runId = null, now: nowInput, scopePause: existingPause = null,
  } = input;
  const policy = { ...defaultPolicy(), ...(rawPolicy || {}) };
  const now = typeof nowInput === "number" ? nowInput : Date.now();
  const at = new Date(now).toISOString();
  const cls = failure.class;
  if (policy.respectProviderLimits === false) {
    return { outcome: "bypass", lane: {}, pauseEvent: null, reason: "respectProviderLimits_false" };
  }
  if (!scope || !isQuotaScopeValid(scope)) {
    const e = new Error("quotaFailureTransition requires a valid scope");
    e.code = "EINVAL";
    throw e;
  }
  const basePatch = {
    failureClass: cls || "unknown_crash",
    lastError: failure.message ? sanitizeProviderMessage(failure.message, 500) : cls || null,
  };
  if (cls === "auth_error" || cls === "configuration_error" || cls === "session_error") {
    return {
      outcome: "needs_attention",
      lanePatch: {
        ...basePatch,
        phase: "needs_attention",
        nextAttemptAt: null,
        quotaBlockedUntil: null,
        reason: cls,
        ...(cls === "session_error" ? { sessionFreshHint: true } : {}),
      },
      pauseEvent: null,
      reason: cls,
    };
  }
  if (cls !== "usage_limit" && cls !== "quota_exhausted") {
    return {
      outcome: "bypass",
      lanePatch: basePatch,
      pauseEvent: null,
      reason: "not_quota",
    };
  }

  const quotaFailures = (Number.isInteger(laneState.quotaFailures) ? laneState.quotaFailures : 0) + 1;
  const maxWaitMs = Number.isFinite(policy.maxQuotaWaitMs) ? policy.maxQuotaWaitMs : DEFAULT_MAX_WAIT_MS;
  const maxFailures = Number.isInteger(policy.maxQuotaFailures) && policy.maxQuotaFailures > 0 ? policy.maxQuotaFailures : 4;
  const graceMs = Number.isFinite(policy.quotaResetGraceMs) ? policy.quotaResetGraceMs : 30000;
  const jitterMax = Number.isFinite(policy.quotaResumeJitterMs) ? policy.quotaResumeJitterMs : 60000;
  const opaque = Array.isArray(policy.quotaOpaqueBackoffMs) && policy.quotaOpaqueBackoffMs.length
    ? policy.quotaOpaqueBackoffMs
    : [120000, 300000, 900000];

  const resetMs = failure.resetAt ? Date.parse(failure.resetAt) : NaN;
  const hasFutureReset = Number.isFinite(resetMs) && resetMs > now + 1000;
  const tooFar = hasFutureReset && (resetMs - now) > maxWaitMs;
  const hardQuota = cls === "quota_exhausted";
  const isOrchestrator = lane === "orchestrator";
  const lastFailure = {
    at,
    lane,
    runId,
    class: cls,
    ...(failure.code ? { code: failure.code } : {}),
    ...(failure.message ? { message: sanitizeProviderMessage(failure.message, 500) } : {}),
    ...(hasFutureReset ? { resetAt: new Date(resetMs).toISOString() } : {}),
  };

  if (hardQuota || tooFar) {
    const reason = hardQuota ? "quota_exhausted" : "reset_too_far";
    const pauseEvent = {
      scope,
      state: "manual_block",
      pausedUntil: tooFar ? new Date(resetMs).toISOString() : null,
      reason,
      resetSource: failure.resetSource || null,
      manualRequired: true,
      class: cls,
      lane,
      runId,
      at,
      code: failure.code,
      message: failure.message,
      ...(tooFar ? { resetAt: new Date(resetMs).toISOString() } : {}),
      failuresDelta: 1,
    };
    return {
      outcome: "needs_attention",
      lanePatch: {
        ...basePatch,
        phase: "needs_attention",
        failureClass: cls,
        quotaFailures,
        quotaBlockedUntil: tooFar ? new Date(resetMs).toISOString() : null,
        nextAttemptAt: null,
        reason,
        ...(tooFar ? { reportedResetAt: new Date(resetMs).toISOString() } : {}),
      },
      pauseEvent,
      reason,
      hardQuota,
    };
  }

  // usage_limit: pick scheduled pause deadline.
  let newPauseUntilMs;
  let pauseReason = "usage_limit";
  let resetSource = null;
  let effectiveResetIso = null;
  if (hasFutureReset) {
    effectiveResetIso = new Date(resetMs).toISOString();
    newPauseUntilMs = resetMs + graceMs;
    resetSource = failure.resetSource || "explicit";
  } else {
    const idx = Math.min(Math.max(0, quotaFailures - 1), opaque.length - 1);
    const delay = opaque[idx];
    newPauseUntilMs = now + delay;
    resetSource = "opaque";
  }
  // Max-merge with any active existing scope pause for this lane's retry.
  let mergedUntilMs = newPauseUntilMs;
  if (existingPause && existingPause.active !== false) {
    if (existingPause.state === "manual_block" || existingPause.manualRequired) {
      // Do not clear manual block; keep lane waiting but gate will defer.
      const ep = existingPause.pausedUntil ? Date.parse(existingPause.pausedUntil) : NaN;
      if (Number.isFinite(ep) && ep > mergedUntilMs) mergedUntilMs = ep;
    } else if (existingPause.pausedUntil) {
      const ep = Date.parse(existingPause.pausedUntil);
      if (Number.isFinite(ep) && ep > mergedUntilMs) mergedUntilMs = ep;
    }
  }
  // Jitter is computed against the reported reset (or pseudo reset time for
  // opaque waits) so it is deterministic for a given failure.
  const jitterBasis = effectiveResetIso || new Date(newPauseUntilMs).toISOString();
  const jitter = isOrchestrator ? 0 : deterministicJitter(scope, lane, jitterBasis, jitterMax);
  const nextAttemptMs = mergedUntilMs + jitter;
  const pauseEvent = {
    scope,
    state: "auto_paused",
    pausedUntil: new Date(newPauseUntilMs).toISOString(),
    reason: pauseReason,
    resetSource,
    manualRequired: false,
    class: cls,
    lane,
    runId,
    at,
    code: failure.code,
    message: failure.message,
    ...(effectiveResetIso ? { resetAt: effectiveResetIso } : {}),
    failuresDelta: 1,
  };

  // Cap and auto-resume policy checks still record/extend the shared pause.
  if (quotaFailures >= maxFailures) {
    return {
      outcome: "needs_attention",
      lanePatch: {
        ...basePatch,
        phase: "needs_attention",
        failureClass: cls,
        quotaFailures,
        quotaBlockedUntil: null,
        nextAttemptAt: null,
        lastError: failure.message ? sanitizeProviderMessage(failure.message, 500) : "quota failure cap reached",
        reason: "quota_cap",
      },
      pauseEvent,
      reason: "quota_cap",
    };
  }
  if (policy.quotaAutoResume === false) {
    return {
      outcome: "needs_attention",
      lanePatch: {
        ...basePatch,
        phase: "needs_attention",
        failureClass: cls,
        quotaFailures,
        quotaBlockedUntil: new Date(mergedUntilMs).toISOString(),
        nextAttemptAt: null,
        reason: "quota_auto_resume_disabled",
      },
      pauseEvent,
      reason: "quota_auto_resume_disabled",
    };
  }
  return {
    outcome: "quota_blocked",
    lanePatch: {
      ...basePatch,
      phase: "quota_blocked",
      failureClass: cls,
      quotaFailures,
      quotaScope: scope,
      quotaBlockedUntil: new Date(mergedUntilMs).toISOString(),
      nextAttemptAt: new Date(nextAttemptMs).toISOString(),
      reason: "provider_limit",
      ...(effectiveResetIso ? { resetAt: effectiveResetIso } : {}),
      ...(effectiveResetIso ? { resetSource } : {}),
    },
    pauseEvent,
    reason: "quota_blocked",
  };
}

export function scopeStateForManifest(scope, limitsDoc, nowInput) {
  const now = typeof nowInput === "number" ? nowInput : Date.now();
  const e = limitsDoc && limitsDoc.scopes ? limitsDoc.scopes[scope] : null;
  if (!e) return null;
  if (e.state === "manual_block") return { ...e, scope, active: true, manual: true };
  if (e.state === "auto_paused" && e.pausedUntil && Date.parse(e.pausedUntil) > now) {
    return { ...e, scope, active: true, manual: false };
  }
  return null;
}

export const _internals = { sanitizeProviderMessage, validIso, maxIso };
