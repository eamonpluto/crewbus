// bin/lib/provider-errors.js — pure terminal provider-failure classifier and
// reset-time parser. Reads a bounded tail of the exact run log and only
// terminal error envelopes/error-shaped lines; never assistant/tool prose.
// Zero-dependency, side-effect-free at import time.

import fs from "node:fs";
import {
  CLASSIFIER_TAIL_BYTES, CLASSIFIER_MAX_LINE_BYTES, CLASSIFIER_MESSAGE_MAX,
  PROVIDER_FAILURE_CLASSES,
} from "./supervisor-constants.js";

const STRUCTURED_HARNESSES = new Set(["opencode", "claude", "codex", "grok", "qwen", "deepseek", "freehand"]);
const BOOT_MARKER_RE = /^#\s*crewbus\b.*\b(?:boot|respawn|restart|managed)\b/i;

function asString(v) {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

function firstString(...vals) {
  for (const v of vals) {
    const s = asString(v).trim();
    if (s) return s;
  }
  return "";
}

export function sanitizeProviderMessage(raw, maxLen = CLASSIFIER_MESSAGE_MAX) {
  let s = asString(raw);
  if (!s) return "";
  // Strip URL userinfo and query/hash, keeping only scheme+host+path.
  s = s.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, "$1[REDACTED]@");
  s = s.replace(/\b(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1");
  // Redact common token/credential-shaped strings.
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  s = s.replace(/\b(?:sk|rk|pk|abt)-[A-Za-z0-9._-]{6,}\b/g, "[REDACTED]");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, "[REDACTED]");
  s = s.replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "[REDACTED]");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  s = s.replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|authorization)\b(\s*[:=]\s*)(["']?)[^\s"',;}]+\3/gi, "$1$2[REDACTED]");
  // Strip control characters and collapse whitespace.
  s = s.replace(/[\x00-\x1f\x7f]+/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > maxLen) s = s.slice(0, Math.max(0, maxLen - 1)) + "…";
  return s;
}

function safeCode(raw) {
  const s = asString(raw).trim();
  if (!s) return undefined;
  const m = /^[A-Za-z0-9_.:/-]{1,120}$/.exec(s);
  return m ? s : s.replace(/[^A-Za-z0-9_.:/-]/g, "_").slice(0, 120);
}

function parseDurationMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw;
  const s = asString(raw).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  // Go duration (e.g. 4m42s, 1h2m3.5s, 500ms) or human spacing (4m 42s).
  const go = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/i;
  if (go.test(s.replace(/\s+/g, ""))) {
    const compact = s.replace(/\s+/g, "");
    let total = 0;
    let consumed = 0;
    const re = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/gi;
    const mult = { ns: 1e-6, us: 1e-3, "µs": 1e-3, ms: 1, s: 1000, m: 60000, h: 3600000 };
    let m;
    while ((m = re.exec(compact))) {
      consumed += m[0].length;
      total += Number(m[1]) * mult[m[2].toLowerCase()];
    }
    if (consumed === compact.length) return Math.round(total);
  }
  return parseRelativeDurationText(s);
}

function parseRelativeDurationText(text) {
  const s = String(text || "");
  // "4m42s", "1h 2m", "30 seconds", "5 minutes", "1 day"
  const tokenRe = /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)(?![a-z])/gi;
  let total = 0;
  let found = false;
  let m;
  while ((m = tokenRe.exec(s))) {
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    const u = m[2].toLowerCase();
    let ms = 0;
    if (/^(ms|millisecond)/.test(u)) ms = n;
    else if (/^(s|sec|second)/.test(u)) ms = n * 1000;
    else if (/^(m|min|minute)/.test(u)) ms = n * 60000;
    else if (/^(h|hr|hour)/.test(u)) ms = n * 3600000;
    else if (/^(d|day)/.test(u)) ms = n * 86400000;
    else if (/^(w|week)/.test(u)) ms = n * 604800000;
    total += ms;
    found = true;
  }
  return found && total >= 0 ? Math.round(total) : null;
}

function resolveTimezone(opts, launchSpec) {
  let raw;
  if (opts && Object.prototype.hasOwnProperty.call(opts, "tz")) raw = opts.tz;
  else if (launchSpec && (launchSpec.tz || launchSpec.timezone)) raw = launchSpec.tz || launchSpec.timezone;
  else if (process.env.TZ) raw = process.env.TZ;
  else {
    try { raw = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { raw = null; }
  }
  if (raw === null || raw === false || raw === undefined || String(raw).trim() === "") return null;
  const zone = String(raw).trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(new Date(0));
    return zone;
  } catch {
    return null;
  }
}

function wallTimeInZone(ms, tz) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = {};
  for (const p of dtf.formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return parts;
}

function zonedWallToUtcMs(y, mo, d, h, mi, se, tz) {
  const target = Date.UTC(y, mo - 1, d, h, mi, se || 0);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = wallTimeInZone(guess, tz);
    const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second);
    const diff = target - asUTC;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function parseIsoTime(raw, tz) {
  const s = asString(raw).trim();
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (!m) return null;
  const [, y, mo, d, h, mi, se, frac, zone] = m;
  if (zone) {
    let iso = `${y}-${mo}-${d}T${h}:${mi}:${se || "00"}`;
    if (frac) iso += "." + frac.padEnd(3, "0");
    if (/^z$/i.test(zone)) iso += "Z";
    else {
      const z = zone.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
      iso += z;
    }
    const t = Date.parse(iso);
    return Number.isNaN(t) ? null : t;
  }
  if (!tz) return null; // timezone-less rejected when no TZ can be resolved
  const t = zonedWallToUtcMs(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(se || 0), tz);
  return Number.isNaN(t) ? null : t;
}

function parseEpochOrIso(raw, tz) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Heuristic: causal timestamps are epoch seconds (~1.7e9) or ms (~1.7e12).
    if (raw > 1e11) return { ms: raw, source: "explicit" };
    if (raw > 1e8) return { ms: raw * 1000, source: "explicit" };
    return null;
  }
  const s = asString(raw).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (n > 1e11) return { ms: Math.round(n), source: "explicit" };
    if (n > 1e8) return { ms: Math.round(n * 1000), source: "explicit" };
    return null;
  }
  const t = parseIsoTime(s, tz);
  if (t !== null) return { ms: t, source: "explicit" };
  return null;
}

const CLOCK_RE = /\b(?:try again|resets?|available|retry)\s+(?:at|on)\s+(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+)?(?:([A-Z][a-z]{2,8})\s+(\d{1,2})(?:,\s*(\d{4}))?[,\s]+)?(\d{1,2})(?::(\d{2}))?\s*(AM|PM)\b/i;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function parseClockReset(text, observedAt, tz) {
  const m = CLOCK_RE.exec(String(text || ""));
  if (!m) return null;
  if (!tz) return null; // timezone-less clock rejected when no TZ resolved
  const monRaw = m[1];
  const dayRaw = m[2];
  const yearRaw = m[3];
  let hour = Number(m[4]);
  const min = Number(m[5] || 0);
  const ap = String(m[6]).toUpperCase();
  if (!Number.isFinite(hour) || !Number.isFinite(min) || min > 59) return null;
  if (hour < 1 || hour > 12) return null;
  if (ap === "AM") { if (hour === 12) hour = 0; }
  else { if (hour !== 12) hour += 12; }
  const obs = typeof observedAt === "number" ? observedAt : Date.parse(observedAt);
  if (Number.isNaN(obs)) return null;
  const nowWall = wallTimeInZone(obs, tz);
  if (monRaw && dayRaw) {
    const month = MONTHS[String(monRaw).slice(0, 3).toLowerCase()];
    const day = Number(dayRaw);
    if (!month || !day || day < 1 || day > 31) return null;
    let year = yearRaw ? Number(yearRaw) : nowWall.year;
    let t = zonedWallToUtcMs(year, month, day, hour, min, 0, tz);
    if (!yearRaw) {
      // Next occurrence after observed failure.
      while (t <= obs) {
        const ny = new Date(t).getUTCFullYear() + 1;
        t = zonedWallToUtcMs(ny, month, day, hour, min, 0, tz);
      }
    }
    if (!(t > obs)) return null;
    return t + 60000; // minute precision rounds up to next minute
  }
  let t = zonedWallToUtcMs(nowWall.year, nowWall.month, nowWall.day, hour, min, 0, tz);
  if (t <= obs) {
    // Try next calendar day (handles month/year rollover via Date).
    const nextDay = new Date(Date.UTC(nowWall.year, nowWall.month - 1, nowWall.day + 1));
    t = zonedWallToUtcMs(nextDay.getUTCFullYear(), nextDay.getUTCMonth() + 1, nextDay.getUTCDate(), hour, min, 0, tz);
  }
  if (!(t > obs)) return null;
  return t + 60000;
}

function normalizeKey(k) {
  return String(k || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseResetValue(key, value, observedAt, tz) {
  const k = normalizeKey(key);
  const out = [];
  if (value === null || value === undefined) return out;
  // Absolute reset timestamp fields.
  if (/^(resetat|resetsat|resetdate|resettime|resettimestamp|quotaresettimestamp|quotaresetat|quota_reset|until|expiresat|expires|retryat)$/.test(k)) {
    if (typeof value === "number") {
      const p = parseEpochOrIso(value, tz);
      if (p) out.push(p);
    } else if (typeof value === "string") {
      const p = parseEpochOrIso(value, tz);
      if (p) out.push(p);
      else if (/^\d{4}-\d{2}-\d{2}/.test(value.trim())) {
        const t = parseIsoTime(value, tz);
        if (t !== null) out.push({ ms: t, source: "explicit" });
      }
    }
    return out;
  }
  if (/^(retryafter|retryafterms|retrydelay|retrydelayms|quotaresetdelay|resetdelay|resetin|retryin)$/.test(k)) {
    const isMs = /ms$/.test(k);
    let ms = null;
    if (typeof value === "number") {
      ms = isMs ? value : (/^(retryafter|retrydelay|quotaresetdelay|resetdelay|resetin|retryin)$/.test(k) ? value * 1000 : value);
    } else {
      const s = asString(value).trim();
      if (/^\d+(?:\.\d+)?$/.test(s)) ms = Number(s) * (isMs ? 1 : 1000);
      else {
        // HTTP-date (Retry-After date form).
        if (/^[A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}/.test(s)) {
          const t = Date.parse(s);
          if (!Number.isNaN(t)) out.push({ ms: t, source: "retry_after" });
        }
        ms = parseDurationMs(s);
      }
    }
    if (ms !== null && Number.isFinite(ms) && ms >= 0) {
      const obs = typeof observedAt === "number" ? observedAt : Date.parse(observedAt);
      if (!Number.isNaN(obs)) {
        out.push({ ms: obs + ms, source: "retry_after", delayMs: ms });
        out.push({ ms: obs + ms, source: "relative", delayMs: ms });
      }
    }
  }
  return out;
}

function collectResetCandidates(obj, out, opts, depth = 0, seen = { n: 0 }) {
  if (!obj || depth > 6 || seen.n > 300) return;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 50)) collectResetCandidates(item, out, opts, depth + 1, seen);
    return;
  }
  if (typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj)) {
    seen.n++;
    if (seen.n > 300) return;
    if (v && typeof v === "object") {
      // Numeric/string retry values inside "headers" style maps.
      if (normalizeKey(k) === "headers" && v && typeof v === "object") {
        for (const [hk, hv] of Object.entries(v)) collectResetCandidates({ [hk]: hv }, out, opts, depth + 1, seen);
      } else {
        collectResetCandidates(v, out, opts, depth + 1, seen);
      }
      continue;
    }
    const parsed = parseResetValue(k, v, opts.observedAt, opts.tz);
    for (const c of parsed) out.push(c);
  }
}

const TEXT_RESET_PATTERNS = [
  { re: /\b(?:resets?|retry|try again|available|back)\s+(?:in|after)\s+([0-9][0-9a-zA-Z.\s]{0,40})/i, source: "relative" },
  { re: /\b(?:resets?\s+at|reset\s+time)\s*[:=]?\s*([0-9]{4}-\d{2}-\d{2}[T ][^\s,;]+)/i, source: "explicit" },
  { re: /\bretry[-_ ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*s?\b/i, source: "retry_after" },
  { re: /\bquotaResetDelay\s*[:=]?\s*["']?([0-9a-zA-Z.]+)["']?/i, source: "relative" },
];

function collectTextCandidates(text, observedAt, tz) {
  const out = [];
  const s = String(text || "");
  if (!s) return out;
  // Explicit ISO timestamps anywhere in the message.
  const isoRe = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
  let m;
  while ((m = isoRe.exec(s))) {
    const t = parseIsoTime(m[0], tz);
    if (t !== null) out.push({ ms: t, source: "explicit" });
  }
  for (const p of TEXT_RESET_PATTERNS) {
    const mm = p.re.exec(s);
    if (!mm) continue;
    if (p.source === "explicit") {
      const t = parseIsoTime(mm[1], tz);
      if (t !== null) out.push({ ms: t, source: "explicit" });
      continue;
    }
    if (p.source === "retry_after") {
      const delay = Number(mm[1]) * 1000;
      const obs = typeof observedAt === "number" ? observedAt : Date.parse(observedAt);
      if (Number.isFinite(delay) && delay >= 0 && !Number.isNaN(obs)) out.push({ ms: obs + delay, source: "retry_after", delayMs: delay });
      continue;
    }
    const delay = parseRelativeDurationText(mm[1]);
    const obs = typeof observedAt === "number" ? observedAt : Date.parse(observedAt);
    if (delay !== null && delay >= 0 && !Number.isNaN(obs)) out.push({ ms: obs + delay, source: p.source, delayMs: delay });
  }
  // Claude CLI usage-limit envelopes embed the reset epoch after a pipe:
  // "Claude AI usage limit reached|1735689600".
  const pipeEpoch = /\|\s*(\d{10,13})\b/.exec(s);
  if (pipeEpoch) {
    const n = Number(pipeEpoch[1]);
    if (Number.isFinite(n) && n > 0) {
      const ms = n > 1e11 ? n : n * 1000;
      if (ms > 1e12) out.push({ ms, source: "explicit" });
    }
  }
  const clock = parseClockReset(s, observedAt, tz);
  if (clock !== null) out.push({ ms: clock, source: "clock" });
  return out;
}

const CODE_RE = /\b(rate_limit_error|rate_limit_exceeded|insufficient_quota|invalid_api_key|authentication_error|permission_error|invalid_request_error|not_found_error|context_length_exceeded|overloaded_error|api_error|quota_exceeded|resource_exhausted|too_many_requests|model_not_found|session_error|invalid_session|invalid_signature|request_too_large|internal_error|service_unavailable|payment_required|billing_hard_limit_reached)\b/i;

const QUOTA_HARD_RE = /(\b402\b|payment\s+required|insufficient[_\s-]*(quota|credits?|balance|funds)|out of (?:credits?|quota)|credit[s]? (?:balance|exhausted|limit)|billing|balance (?:is )?(?:too low|exhausted|insufficient)|hard[_\s-]*limit|admin(?:istrator)?[_\s-]*cap|workspace[_\s-]*(?:limit|cap|quota)[_\s-]*(?:reached|exceeded)|spend(?:ing)?[_\s-]*limit)/i;
const QUOTA_USAGE_RE = /(\brate[_\s-]*limit|rate\s+limited|too\s+many\s+requests|\busage[_\s-]*limit|quota[_\s-]*(?:exceeded|exhausted|limit|reached)|resource[_\s-]*exhausted|limit[_\s-]*exceeded|token[s]?[_\s-]*(?:limit|quota)|subscription[_\s-]*(?:limit|expired|quota)|window[_\s-]*(?:limit|exhausted)|429)/i;
const AUTH_RE = /(invalid[_\s-]*api[_\s-]*key|authentication|unauthori[sz]ed|permission[_\s-]*denied|forbidden|access[_\s-]*denied|invalid[_\s-]*token|expired[_\s-]*(?:token|login|session)|not\s+logged\s+in|login\s+required|api[_\s-]*key.*(?:invalid|missing)|401|403)/i;
const SESSION_RE = /(session\b.*(?:corrupt|invalid|expired|too[_\s-]*large|not[_\s-]*found|signature|mismatch)|conversation\b.*(?:corrupt|invalid|too[_\s-]*large|signature)|invalid[_\s-]*(?:session|signature)|resume[_\s-]*(?:failed|rejected|error)|cannot[_\s-]*resume|failed[_\s-]*to[_\s-]*resume|model.*rejects?.*(?:history|conversation))/i;
const CONFIG_RE = /(invalid[_\s-]*model|unknown[_\s-]*model|model[_\s-]*not[_\s-]*found|no such model|unsupported[_\s-]*(?:model|parameter|option)|invalid[_\s-]*(?:parameter|request)|bad request|invalid_request_error|max[_\s-]*tokens.*(?:too|exceed)|context[_\s-]*length[_\s-]*exceeded|unknown[_\s-]*parameter|configuration[_\s-]*(?:error|invalid)|misconfigur)/i;
const TRANSIENT_RE = /(overloaded|service[_\s-]*unavailable|temporarily[_\s-]*unavailable|try\s+again\s+later|connection[_\s-]*(?:reset|refused|closed|error)|econnreset|etimedout|econnrefused|epipe|socket\s+hang\s+up|network\s+(?:error|timeout|reset)|timed?\s*out|stream\s*(?:drop|closed|reset)|broken\s+pipe|provider[\s_-]*busy|server\s+busy|internal[_\s-]*server[_\s-]*error|bad\s+gateway|gateway\s+timeout|500|502|503|504|408|425)/i;

function extractStatus(code, message) {
  for (const v of [code]) {
    if (typeof v === "number" && v >= 400 && v <= 599) return v;
    if (typeof v === "string" && /^[45]\d\d$/.test(v.trim())) return Number(v.trim());
  }
  const s = String(message || "");
  let m = /\b(?:api\s*error|http(?:\/\d(?:\.\d)?)?|error|status(?:\s*code)?)\s*[:=]?\s*([45]\d\d)\b/i.exec(s);
  if (m) return Number(m[1]);
  m = /\b([45]\d\d)\s+(?:error|status|too many|forbidden|unauthorized|payment|bad request|internal|service)\b/i.exec(s);
  if (m) return Number(m[1]);
  return undefined;
}

function extractCode(evidence) {
  const cands = [
    evidence.code, evidence.type, evidence.api_error_type, evidence.errorType,
    evidence.error && evidence.error.code, evidence.error && evidence.error.type,
  ];
  for (const c of cands) {
    const s = safeCode(c);
    if (s && !["result", "error", "failed", "turn.failed", "execution.failed", "message"].includes(s.toLowerCase())) return s;
  }
  const m = CODE_RE.exec(evidence.message || "");
  return m ? m[1] : undefined;
}

function classifyEvidence(evidence, tz, observedAt, launchSpec) {
  const message = evidence.message || "";
  const code = extractCode(evidence);
  const status = evidence.status !== undefined ? evidence.status : extractStatus(code, message);
  const blob = `${code || ""} ${message}`.toLowerCase();
  let cls = null;
  let manualRequired = false;
  if (QUOTA_HARD_RE.test(blob) || status === 402 || /insufficient_quota/i.test(blob)) {
    cls = "quota_exhausted";
    manualRequired = true;
  } else if (QUOTA_USAGE_RE.test(blob) || status === 429) {
    cls = "usage_limit";
  } else if (AUTH_RE.test(blob) || status === 401 || status === 403) {
    cls = "auth_error";
    manualRequired = true;
  } else if (SESSION_RE.test(blob)) {
    cls = "session_error";
    manualRequired = true;
  } else if (CONFIG_RE.test(blob) || status === 400 || status === 404 || status === 422) {
    cls = "configuration_error";
    manualRequired = true;
  } else if (TRANSIENT_RE.test(blob) || (status >= 500 && status <= 599) || status === 408 || status === 425) {
    cls = "provider_transient";
  } else {
    cls = "unknown_crash";
  }
  // Reset candidates from structured evidence plus bounded message text.
  const candidates = [];
  if (evidence.raw) collectResetCandidates(evidence.raw, candidates, { observedAt, tz });
  if (evidence.extra) collectResetCandidates(evidence.extra, candidates, { observedAt, tz });
  if (message) candidates.push(...collectTextCandidates(message, observedAt, tz));
  if (evidence.text) candidates.push(...collectTextCandidates(evidence.text, observedAt, tz));
  const obs = typeof observedAt === "number" ? observedAt : Date.parse(observedAt);
  const valid = [];
  for (const c of candidates) {
    if (!c || !Number.isFinite(c.ms)) continue;
    if (c.ms <= obs + 1000) continue; // past/expired/immediate-retry resets rejected
    valid.push(c);
  }
  // All exhausted windows must reopen: choose the latest valid future reset.
  let chosen = null;
  const rank = { explicit: 4, retry_after: 3, relative: 2, clock: 1, opaque: 0 };
  for (const c of valid) {
    if (!chosen || c.ms > chosen.ms || (c.ms === chosen.ms && (rank[c.source] || 0) > (rank[chosen.source] || 0))) chosen = c;
  }
  const retryAfterMs = chosen && typeof chosen.delayMs === "number" ? chosen.delayMs : undefined;
  const retryable = cls === "usage_limit" || cls === "provider_transient" || cls === "unknown_crash";
  return {
    class: cls,
    ...(code ? { code } : {}),
    retryable,
    ...(chosen ? { resetAt: new Date(chosen.ms).toISOString(), resetSource: chosen.source } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    message: sanitizeProviderMessage(message || code || cls),
    ...(manualRequired ? { manualRequired: true } : {}),
  };
}

function asErrorEvidence(obj, harness) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const typeRaw = firstString(obj.type, obj.event, obj.kind, obj.event_type);
  const type = typeRaw.toLowerCase();
  const role = firstString(obj.role).toLowerCase();
  // Assistant messages / tool records / streaming deltas are not terminal errors.
  if (role === "assistant" || role === "tool" || role === "user") return null;
  if (/tool|assistant|delta|step[_-]?start|step[_-]?finish|message[_-]?start|message[_-]?update|text[_-]?delta/.test(type)) {
    // A tool_result with error is a tool failure, not a provider failure.
    return null;
  }
  const itemType = obj.item && typeof obj.item === "object" ? firstString(obj.item.type).toLowerCase() : "";
  if (/tool|assistant|agent_message/.test(itemType) && type !== "error") return null;

  const isTerminalType =
    /^(error|error_event|turn\.failed|turn_failed|execution\.failed|execution_failed|run\.failed|run_failed|failed|failure|provider\.error|stream\.error|session\.error|response\.failed|request\.failed|fatal|panic)$/.test(type) ||
    /\.failed$/.test(type) || /(?:^|[._-])failed$/.test(type);
  const isResultError = type === "result" && (
    obj.is_error === true || obj.api_error_status !== undefined ||
    (typeof obj.subtype === "string" && /error|fail/i.test(obj.subtype)) ||
    (obj.error !== undefined && obj.error !== null && obj.error !== false)
  );
  const hasErrorField = obj.error !== undefined && obj.error !== null && obj.error !== false && typeof obj.error !== "boolean";
  const hasExplicitErrorFlag = obj.is_error === true || obj.isError === true;
  // Nested item error (codex-style item.completed {item:{type:"error"}}).
  const itemError = obj.item && typeof obj.item === "object" && /(?:^|[._-])error/.test(firstString(obj.item.type).toLowerCase()) ? obj.item : null;
  if (!isTerminalType && !isResultError && !hasExplicitErrorFlag && !itemError) {
    if (!(hasErrorField && (obj.status !== undefined || obj.statusCode !== undefined || obj.http_status !== undefined || type === ""))) return null;
  }
  const src = itemError || obj;
  const errObj = (src.error && typeof src.error === "object" && !Array.isArray(src.error)) ? src.error : null;
  const sources = [];
  const addSource = (o, d) => {
    if (!o || typeof o !== "object" || Array.isArray(o) || d > 5 || sources.includes(o)) return;
    sources.push(o);
    for (const k of ["data", "error", "detail", "cause", "body", "details"]) {
      if (o[k] && typeof o[k] === "object" && !Array.isArray(o[k])) addSource(o[k], d + 1);
    }
    for (const k of ["responseBody", "response", "bodyText"]) {
      if (typeof o[k] === "string" && o[k].trim().startsWith("{")) {
        try { addSource(JSON.parse(o[k]), d + 1); } catch {}
      }
    }
  };
  addSource(src, 0);
  addSource(errObj, 1);
  const msgParts = [];
  for (const o of sources) {
    for (const k of ["message", "result", "detail", "reason", "text", "body", "description"]) {
      if (typeof o[k] === "string" && o[k]) msgParts.push(o[k]);
    }
  }
  if (typeof src.error === "string") msgParts.push(src.error);
  const uniqParts = [...new Set(msgParts)];
  const message = uniqParts.join(" | ").slice(0, 8192);
  if (!message && !hasErrorField && !isTerminalType && !hasExplicitErrorFlag && !itemError) return null;
  const pickVal = (keys) => {
    for (const o of sources) for (const k of keys) {
      if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k];
    }
    return undefined;
  };
  const statusCand = pickVal(["status", "statusCode", "status_code", "http_status", "httpStatus", "api_error_status", "apiErrorStatus"]) ?? obj.api_error_status;
  let status;
  if (typeof statusCand === "number" && statusCand >= 400 && statusCand <= 599) status = statusCand;
  else if (typeof statusCand === "string" && /^[45]\d\d$/.test(statusCand.trim())) status = Number(statusCand.trim());
  const genericTypes = new Set(["error", "result", "response", "message", "event", "failed", "api_error"]);
  const specificKeys = ["code", "api_error_type", "apiErrorType", "error_code", "errorCode"];
  let codeCand;
  for (const k of specificKeys) {
    for (const o of sources) {
      if (o[k] !== undefined && o[k] !== null && o[k] !== "") { codeCand = o[k]; break; }
    }
    if (codeCand !== undefined) break;
  }
  if (codeCand === undefined) {
    for (const k of ["type", "name"]) {
      for (const o of sources) {
        const v = o[k];
        if (typeof v === "string" && v && !genericTypes.has(v.toLowerCase())) { codeCand = v; break; }
      }
      if (codeCand !== undefined) break;
    }
  }
  const extra = {};
  for (const o of sources) {
    for (const [k, v] of Object.entries(o)) {
      if (v !== null && typeof v !== "object") extra[k] = v;
    }
    if (o.headers && typeof o.headers === "object") extra.headers = o.headers;
  }
  if (src.api_error_type !== undefined) extra.api_error_type = src.api_error_type;
  if (src.error_type !== undefined) extra.error_type = src.error_type;
  return {
    message,
    status,
    code: codeCand,
    type: src.type || obj.type,
    api_error_type: extra.api_error_type,
    errorType: extra.error_type,
    raw: src,
    extra,
    text: message,
  };
}

const ERROR_LINE_RE = /^\s*(?:\[[^\]]+\]\s*)?(?:(?:cursor|antigravity|opencode|claude|codex|grok|qwen|deepseek)\s*:\s*)?(?:API\s*Error|Error|ERROR|error|FATAL|fatal|panic|panic:|request\s+failed|failed|uncaught|Exception|TypeError|RangeError)\b/;
const RESET_META_RE = /\b(?:quotaResetTimeStamp|quotaResetDelay|retry[-_ ]?after|resets?\s+(?:in|at)\b|try\s+again\s+(?:at|in)\b)/i;
const KNOWN_CODE_LINE_RE = /(rate_limit_error|rate_limit_exceeded|insufficient_quota|invalid_api_key|authentication_error|permission_error|invalid_request_error|context_length_exceeded|overloaded_error|api_error|quota_exceeded|resource_exhausted|too_many_requests|model_not_found|session_error|service_unavailable)/i;
const HTTP_LINE_RE = /\b(?:HTTP\/\d(?:\.\d)?\s+[45]\d\d|HTTP\s+[45]\d\d|status(?:\s+code)?\s*[:=]?\s*[45]\d\d|StatusCode\s*[:=]?\s*[45]\d\d)\b/;

function isErrorLine(line, harness) {
  const s = String(line || "").trim();
  if (!s) return false;
  if (ERROR_LINE_RE.test(s) || KNOWN_CODE_LINE_RE.test(s) || HTTP_LINE_RE.test(s)) return true;
  if (/(quotaResetTimeStamp|quotaResetDelay|Resets\s+in\b)/i.test(s) && /(exceed|exhaust|limit|error|fail|429|too many|resource|rate)/i.test(s)) return true;
  // Provider fixed error envelopes on plain output.
  if (/\b(?:rate\s*limit(?:ed)?|quota\s*exceed(?:ed)?|insufficient\s+credits?|invalid\s+api\s+key)\b/i.test(s) && /\b(?:http|status|error|code|429|402|401|403)\b/i.test(s)) return true;
  return false;
}

function parseKeyValues(line) {
  const extra = {};
  const patterns = [
    [/(?:quotaResetTimeStamp|resetTimeStamp|reset_at|resetAt)\s*[:=]\s*["']?([^"',\s}]+)/i, "quotaResetTimeStamp"],
    [/(?:quotaResetDelay|retryDelay)\s*[:=]\s*["']?([^"',\s}]+)/i, "quotaResetDelay"],
    [/(?:retry[-_ ]?after)\s*[:=]\s*["']?([^"',\s}]+)/i, "retryAfter"],
    [/\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status(?:\s+code)?\s*[:=]?\s*)([45]\d\d)\b/i, "status"],
  ];
  for (const [re, key] of patterns) {
    const m = re.exec(line);
    if (m) {
      if (key === "status") extra._lineStatus = Number(m[1]);
      else extra[key] = m[1];
    }
  }
  return extra;
}

function plainEvidence(line, harness) {
  if (!isErrorLine(line, harness)) return null;
  const structured = STRUCTURED_HARNESSES.has(harness);
  if (structured) {
    const explicit = HTTP_LINE_RE.test(line) || KNOWN_CODE_LINE_RE.test(line) || /\bAPI\s*Error\b|["']?is_error["']?\s*:\s*true/i.test(line) || /(?:rate[_\s-]*limit(?:ed|_error|_exceeded)?|quota[_\s-]*(?:exhausted|exceeded)|resource_exhausted|insufficient[_\s-]*quota|too\s+many\s+requests)/i.test(line);
    if (!explicit) return null;
  }
  const kv = parseKeyValues(line);
  return {
    message: line.slice(0, 8192),
    status: kv._lineStatus,
    raw: null,
    extra: kv,
    text: line.slice(0, 8192),
  };
}

function extractEvidenceFromText(text, harness) {
  const lines = String(text || "").split(/\r?\n/);
  const evidence = [];
  let seen = 0;
  for (let rawLine of lines) {
    if (seen++ > 5000) break;
    let line = rawLine;
    if (Buffer.byteLength(line, "utf8") > CLASSIFIER_MAX_LINE_BYTES) {
      // Truncated/oversized lines are not safe evidence.
      continue;
    }
    line = line.replace(/\x00/g, "");
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed = null;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      if (parsed !== null) {
        if (Array.isArray(parsed)) {
          for (const item of parsed.slice(0, 50)) {
            const ev = asErrorEvidence(item, harness);
            if (ev) { ev._fromJson = true; evidence.push(ev); }
          }
        } else {
          const ev = asErrorEvidence(parsed, harness);
          if (ev) { ev._fromJson = true; evidence.push(ev); }
        }
        continue; // valid JSON assistant/tool/data records are never plain-scanned
      }
      // Malformed/truncated JSON: only accept explicit error-shaped prefix.
      if (/"type"\s*:\s*"(?:error|turn\.failed|execution\.failed|result)"|"is_error"\s*:\s*true/i.test(trimmed)) {
        const pe = plainEvidence(trimmed, harness);
        if (pe) evidence.push(pe);
      }
      continue;
    }
    const pe = plainEvidence(line, harness);
    if (pe) {
      evidence.push(pe);
    } else if (RESET_META_RE.test(line) && evidence.length > 0) {
      // Multi-line error envelopes (e.g. Antigravity quota metadata on the
      // following line) attach reset hints to the preceding terminal error.
      const last = evidence[evidence.length - 1];
      if (!last._fromJson) {
        last.text = (last.text ? last.text + "\n" : "") + trimmed;
        last.message = (last.message ? last.message + " | " : "") + trimmed.slice(0, 512);
        const kv = parseKeyValues(trimmed);
        for (const [k, v] of Object.entries(kv)) {
          if (k === "_lineStatus") { if (last.status === undefined) last.status = v; }
          else if (last.extra) last.extra[k] = v;
        }
      }
    }
    if (evidence.length > 100) evidence.splice(0, evidence.length - 100);
  }
  return evidence;
}

function readTailText(logPath, maxBytes, logText) {
  if (typeof logText === "string") return { text: logText, truncated: false, fromFile: false };
  if (!logPath) return { text: "", truncated: false, fromFile: false };
  let fd = null;
  try {
    const st = fs.statSync(logPath);
    if (!st.isFile()) return { text: "", truncated: false, fromFile: false };
    const size = st.size;
    const want = Math.min(Math.max(1, maxBytes || CLASSIFIER_TAIL_BYTES), 1024 * 1024);
    const start = Math.max(0, size - want);
    const len = size - start;
    if (len <= 0) return { text: "", truncated: false, fromFile: true };
    const buf = Buffer.alloc(len);
    fd = fs.openSync(logPath, "r");
    const read = fs.readSync(fd, buf, 0, len, start);
    let text = buf.slice(0, read).toString("utf8");
    let truncated = start > 0;
    if (truncated) {
      const nl = text.indexOf("\n");
      if (nl !== -1) text = text.slice(nl + 1);
      else text = "";
    }
    return { text, truncated, fromFile: true };
  } catch {
    return { text: "", truncated: false, fromFile: false };
  } finally {
    try { if (fd !== null) fs.closeSync(fd); } catch {}
  }
}

// Keep only the tail after the last crewbus boot/restart marker in this log.
export function extractTailAfterMarker(text) {
  const lines = String(text || "").split(/\r?\n/);
  let last = -1;
  for (let i = 0; i < lines.length; i++) {
    if (BOOT_MARKER_RE.test(lines[i])) last = i;
  }
  return last >= 0 ? lines.slice(last + 1).join("\n") : String(text || "");
}

// Public classifier. Returns null when there is no safe terminal evidence;
// otherwise a normalized provider failure record.
export function classifyProviderFailure(input = {}) {
  const harness = String(input.harness || "").toLowerCase();
  const observedAtRaw = input.observedAt !== undefined ? input.observedAt : Date.now();
  const observedAt = typeof observedAtRaw === "number" ? observedAtRaw : Date.parse(observedAtRaw);
  if (Number.isNaN(observedAt)) return null;
  const readTailBytes = Math.min(Math.max(1024, Number(input.readTailBytes) || CLASSIFIER_TAIL_BYTES), 1024 * 1024);
  const tailInfo = readTailText(input.logPath, readTailBytes, input.logText);
  if (!tailInfo.text) return null;
  const tz = resolveTimezone(input, input.launchSpec);
  const scopedText = input.logText !== undefined && input.skipMarkerScan ? tailInfo.text : extractTailAfterMarker(tailInfo.text);
  const evidence = extractEvidenceFromText(scopedText, harness);
  if (evidence.length === 0) return null;
  // Evaluate each evidence record; prefer the last known (non-unknown) record.
  let chosen = null;
  let lastAny = null;
  for (const ev of evidence) {
    const res = classifyEvidence(ev, tz, observedAt, input.launchSpec);
    lastAny = res;
    if (res.class !== "unknown_crash") chosen = res;
  }
  if (!chosen && lastAny) chosen = lastAny;
  if (!chosen) return null;
  if (!PROVIDER_FAILURE_CLASSES.includes(chosen.class)) return null;
  return chosen;
}
