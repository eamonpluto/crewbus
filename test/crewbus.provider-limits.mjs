import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { classifyProviderFailure, sanitizeProviderMessage, extractTailAfterMarker } from "../bin/lib/provider-errors.js";
import {
  resolveQuotaScope, deterministicJitter, quotaFailureTransition,
  readProviderLimits, readProviderLimitsDetailed, mergeProviderLimitFailure,
  isScopePaused, scopePause, pruneExpiredLimits, clearProviderLimit,
  listProviderLimits, withProviderLimitLock, providerScopeLockPath, blockedLanesForScope,
} from "../bin/lib/provider-limits.js";
import { ensureBoard } from "../bin/lib/store.js";
import { defaultPolicy, DEFAULT_POLICY } from "../bin/lib/supervisor-constants.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const FIX = path.join(HERE, "fixtures", "provider-errors");
let failures = 0;
const check = (label, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};
const NOW = "2026-12-30T00:00:00Z";
const NOW_MS = Date.parse(NOW);
const cls = (file, harness, extra = {}) => classifyProviderFailure({
  harness, logPath: path.join(FIX, file), observedAt: NOW, tz: "UTC", ...extra,
});
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), "cb-pl-"));
const cleanup = (dir) => { for (let i = 0; i < 10; i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { /* retry */ } } };

// ================= provider-errors =================
{
  let r = cls("opencode-429-structured.jsonl", "opencode");
  check("classifier: opencode 429 structured + nested response body reset", r && r.class === "usage_limit" && r.resetAt === "2026-12-30T05:00:00.000Z" && r.resetSource === "explicit");
  const again = cls("opencode-429-structured.jsonl", "opencode");
  check("classifier: deterministic identical output", JSON.stringify(r) === JSON.stringify(again));
  r = cls("opencode-402.jsonl", "opencode");
  check("classifier: opencode 402 -> quota_exhausted manual", r && r.class === "quota_exhausted" && r.manualRequired === true);
  r = cls("opencode-resets-at.jsonl", "opencode");
  check("classifier: Resets at ISO", r && r.class === "usage_limit" && r.resetAt === "2026-12-30T05:00:00.000Z");
  r = cls("claude-429-result.jsonl", "claude");
  check("classifier: Claude result error 429 + pipe epoch + assistant prose ignored", r && r.class === "usage_limit" && r.resetAt === "2026-12-30T05:00:00.000Z" && r.resetSource === "explicit");
  check("classifier: Claude auth", cls("claude-auth.jsonl", "claude")?.class === "auth_error");
  check("classifier: Claude config", cls("claude-config.jsonl", "claude")?.class === "configuration_error");
  check("classifier: Claude session beats bad-request config", cls("claude-session.jsonl", "claude")?.class === "session_error");
  r = cls("codex-clock.jsonl", "codex");
  check("classifier: Codex local clock parsed in UTC + minute rounded up", r && r.class === "usage_limit" && r.resetAt === "2026-12-30T17:01:00.000Z" && r.resetSource === "clock");
  r = cls("codex-clock.jsonl", "codex", { tz: "America/New_York" });
  check("classifier: Codex clock respects TZ", r && r.resetAt === "2026-12-30T22:01:00.000Z");
  r = cls("codex-clock.jsonl", "codex", { tz: null });
  check("classifier: timezone-less clock rejected without resolvable TZ", r && r.class === "usage_limit" && !r.resetAt);
  check("classifier: Codex transient", cls("codex-transient.jsonl", "codex")?.class === "provider_transient");
  r = cls("grok-429.jsonl", "grok");
  check("classifier: Grok retry_after seconds", r && r.class === "usage_limit" && r.resetAt === "2026-12-30T00:00:45.000Z" && r.retryAfterMs === 45000);
  check("classifier: qwen 402 credits", cls("qwen-402.jsonl", "qwen")?.class === "quota_exhausted");
  check("classifier: deepseek auth", cls("deepseek-auth.jsonl", "deepseek")?.class === "auth_error");
  r = cls("antigravity-quota.txt", "antigravity");
  check("classifier: Antigravity quotaResetTimeStamp preferred over delay", r && r.class === "usage_limit" && r.resetAt === "2026-12-30T05:00:00.000Z");
  r = cls("antigravity-relative.txt", "antigravity");
  check("classifier: Antigravity Resets in 4m42s", r && r.class === "usage_limit" && r.resetAt === "2026-12-30T00:04:42.000Z" && r.resetSource === "relative");
  r = cls("generic-stderr-429.txt", "opencode");
  check("classifier: generic stderr HTTP 429", r && r.class === "usage_limit");
  check("classifier: generic stderr 503 -> transient", cls("generic-stderr-503.txt", "claude")?.class === "provider_transient");
  check("classifier: cursor plain request failed transient", cls("cursor-transient.txt", "cursor")?.class === "provider_transient");
  check("classifier: assistant/tool/task text ignored", cls("assistant-text-only.jsonl", "claude") === null);
  r = cls("multiple-windows.jsonl", "opencode");
  check("classifier: multiple windows -> latest future reset", r && r.class === "usage_limit" && r.resetAt === "2026-12-31T00:00:00.000Z");
  r = cls("past-reset.jsonl", "opencode");
  check("classifier: past reset rejected", r && r.class === "usage_limit" && !r.resetAt);
  r = cls("403-quota-code.jsonl", "opencode");
  check("classifier: 403 + quota code beats auth", r && r.class === "usage_limit" && r.code === "quota_exceeded");
  r = cls("redaction.jsonl", "opencode");
  check("classifier: redacts tokens/url creds/query", r && !/sk-abcdef/.test(r.message) && !/user:pass/.test(r.message) && !/token=abc/.test(r.message) && !/supersecret/.test(r.message) && !/eyJabcdefgh/.test(r.message) && r.message.length <= 500);
  check("classifier: only tail after last boot marker scanned", cls("boot-marker-old.jsonl", "opencode") === null);
  check("classifier: oversized line skipped, later valid error found", cls("oversized-line.jsonl", "opencode")?.class === "configuration_error");
  check("classifier: missing file returns null", classifyProviderFailure({ harness: "claude", logPath: path.join(FIX, "nope.log"), observedAt: NOW }) === null);
  check("classifier: malformed JSON lines don't throw", classifyProviderFailure({ harness: "claude", logText: '{"type":"error", brok\nnot json\n{"type":"result","is_error":true,"api_error_status":429,"result":"rate limit"}\n', observedAt: NOW, tz: "UTC" })?.class === "usage_limit");
  // structured reset variants
  const text = (obj) => classifyProviderFailure({ harness: "opencode", logText: JSON.stringify(obj), observedAt: NOW, tz: "UTC" });
  let x = text({ type: "error", error: { message: "rate limit", status: 429, reset_at: 1798606800 } });
  check("classifier: epoch seconds structured reset", x && x.resetAt === "2026-12-30T05:00:00.000Z");
  x = text({ type: "error", error: { message: "rate limit", status: 429, reset_at: 1798606800000 } });
  check("classifier: epoch ms structured reset", x && x.resetAt === "2026-12-30T05:00:00.000Z");
  x = text({ type: "error", error: { message: "rate limit", status: 429, retryAfter: 120 } });
  check("classifier: structured Retry-After seconds", x && x.resetAt === "2026-12-30T00:02:00.000Z" && x.resetSource === "retry_after");
  x = text({ type: "error", error: { message: "rate limit", status: 429, headers: { "Retry-After": "Wed, 30 Dec 2026 05:00:00 GMT" } } });
  check("classifier: structured Retry-After HTTP-date", x && x.resetAt === "2026-12-30T05:00:00.000Z");
  x = text({ type: "error", error: { message: "rate limit", status: 429, quotaResetDelay: "4m42s" } });
  check("classifier: Go duration reset", x && x.resetAt === "2026-12-30T00:04:42.000Z");
  x = text({ type: "error", error: { message: "rate limit Resets in 4m42s", status: 429 } });
  check("classifier: plain relative text reset", x && x.resetAt === "2026-12-30T00:04:42.000Z");
  x = classifyProviderFailure({ harness: "opencode", logText: JSON.stringify({ type: "error", error: { message: "rate limit; Resets at 2026-12-30T06:00:00", status: 429 } }), observedAt: NOW, tz: null });
  check("classifier: timezone-less ISO rejected without TZ", x && !x.resetAt);
  x = classifyProviderFailure({ harness: "opencode", logText: JSON.stringify({ type: "error", error: { message: "rate limit; Resets at 2026-12-30T06:00:00", status: 429 } }), observedAt: NOW, tz: "UTC" });
  check("classifier: timezone-less ISO accepted with TZ", x && x.resetAt === "2026-12-30T06:00:00.000Z");
  x = text({ type: "error", error: { message: "local weirdsplosion happened", status: 418 } });
  check("classifier: unrecognized terminal envelope -> unknown_crash", x && x.class === "unknown_crash");
  // bounded tail: error older than 64KiB tail is ignored
  const dir = mk();
  const big = path.join(dir, "big.log");
  fs.writeFileSync(big, '{"type":"error","error":{"message":"usage limit exceeded","status":429}}\n' + "filler line\n".repeat(7000) + '{"type":"text","text":"still working"}\n');
  check("classifier: bounded 64KiB tail ignores old error", classifyProviderFailure({ harness: "opencode", logPath: big, observedAt: NOW }) === null);
  fs.writeFileSync(big, "# crewbus boot w1 at 2026-12-30T00:00:00Z brief b harness opencode\n" + '{"type":"error","error":{"message":"usage limit exceeded","status":429}}\n' + "x".repeat(100000));
  check("classifier: boot marker + huge tail still bounded without throw", classifyProviderFailure({ harness: "opencode", logPath: big, observedAt: NOW }) === null);
  check("sanitize: strips control chars and bounds", (() => { const m = sanitizeProviderMessage("bad\u0000\nmessage " + "a".repeat(900), 100); return !/[\u0000\n]/.test(m) && m.length <= 100; })());
  check("extractTailAfterMarker: returns lines after last marker", extractTailAfterMarker("# crewbus boot a\nold\n# crewbus boot b\nnew") === "new");
}

// ================= scope resolution / jitter / transition =================
{
  check("scope: explicit label", resolveQuotaScope({ harness: "claude", quotaScope: "anthropic-work" }) === "anthropic-work");
  const table = [["claude", "anthropic"], ["codex", "openai"], ["grok", "xai"], ["antigravity", "google"], ["cursor", "cursor"], ["qwen", "qwen"], ["deepseek", "deepseek"]];
  check("scope: harness defaults", table.every(([h, s]) => resolveQuotaScope({ harness: h }) === s));
  check("scope: opencode model prefix", resolveQuotaScope({ harness: "opencode", model: "anthropic/claude-sonnet" }) === "anthropic");
  check("scope: opencode no model -> harness:opencode", resolveQuotaScope({ harness: "opencode" }) === "harness:opencode");
  check("scope: validators reject traversal/bad explicit", (() => { try { resolveQuotaScope({ harness: "claude", quotaScope: "../etc" }); return false; } catch { return true; } })());
  check("jitter: deterministic in range", (() => {
    const a = deterministicJitter("anthropic", "w1", "2026-12-30T05:00:00.000Z", 60000);
    const b = deterministicJitter("anthropic", "w1", "2026-12-30T05:00:00.000Z", 60000);
    const c = deterministicJitter("anthropic", "w2", "2026-12-30T05:00:00.000Z", 60000);
    return a === b && a >= 0 && a <= 60000 && c !== a && deterministicJitter("x", "y", "z", 0) === 0;
  })());

  const reset = "2026-12-30T05:00:00.000Z";
  const failure = { class: "usage_limit", message: "rate limit", resetAt: reset, resetSource: "explicit", code: "rate_limit_error" };
  const policy = defaultPolicy();
  let t = quotaFailureTransition({ laneState: { quotaFailures: 0 }, policy, lane: "w1", scope: "anthropic", failure, runId: "run-1", now: NOW_MS });
  const expectedPause = Date.parse(reset) + policy.quotaResetGraceMs;
  const jitter = deterministicJitter("anthropic", "w1", reset, policy.quotaResumeJitterMs);
  check("transition: usage_limit -> quota_blocked (failures 1)", t.outcome === "quota_blocked" && t.lanePatch.phase === "quota_blocked" && t.lanePatch.quotaFailures === 1);
  check("transition: pause = reset + grace", t.pauseEvent.state === "auto_paused" && Date.parse(t.pauseEvent.pausedUntil) === expectedPause);
  check("transition: nextAttempt = pause + deterministic jitter", Date.parse(t.lanePatch.nextAttemptAt) === expectedPause + jitter && Date.parse(t.lanePatch.quotaBlockedUntil) === expectedPause);
  const tOrch = quotaFailureTransition({ laneState: { quotaFailures: 0 }, policy, lane: "orchestrator", scope: "anthropic", failure, runId: "run-o", now: NOW_MS });
  check("transition: orchestrator no jitter", Date.parse(tOrch.lanePatch.nextAttemptAt) === expectedPause);
  check("transition: failures 2 and 3 still quota_blocked", [1, 2].every((prev) => quotaFailureTransition({ laneState: { quotaFailures: prev }, policy, lane: "w1", scope: "anthropic", failure, now: NOW_MS }).outcome === "quota_blocked"));
  t = quotaFailureTransition({ laneState: { quotaFailures: 3 }, policy, lane: "w1", scope: "anthropic", failure, now: NOW_MS });
  check("transition: failure 4 hits cap -> needs_attention, still extends pause", t.outcome === "needs_attention" && t.lanePatch.phase === "needs_attention" && t.lanePatch.quotaFailures === 4 && t.lanePatch.reason === "quota_cap" && t.pauseEvent.state === "auto_paused");
  // opaque schedule
  const opaque = { class: "usage_limit", message: "usage limit", resetAt: null };
  const delays = [];
  for (const prev of [0, 1, 2]) {
    t = quotaFailureTransition({ laneState: { quotaFailures: prev }, policy, lane: "w1", scope: "anthropic", failure: opaque, now: NOW_MS });
    delays.push(Date.parse(t.pauseEvent.pausedUntil) - NOW_MS);
  }
  check("transition: opaque 2m/5m/15m fallback", delays.join(",") === "120000,300000,900000" && t.outcome === "quota_blocked");
  t = quotaFailureTransition({ laneState: { quotaFailures: 0 }, policy, lane: "w1", scope: "anthropic", failure: opaque, now: NOW_MS });
  check("transition: opaque jitter applies too", Date.parse(t.lanePatch.nextAttemptAt) === NOW_MS + 120000 + deterministicJitter("anthropic", "w1", new Date(NOW_MS + 120000).toISOString(), 60000));
  t = quotaFailureTransition({ laneState: { quotaFailures: 3 }, policy, lane: "w1", scope: "anthropic", failure: opaque, now: NOW_MS });
  check("transition: opaque failure 4 -> needs_attention", t.outcome === "needs_attention" && t.lanePatch.reason === "quota_cap");
  // reset-too-far
  const far = new Date(NOW_MS + policy.maxQuotaWaitMs + 60000).toISOString();
  t = quotaFailureTransition({ laneState: {}, policy, lane: "w1", scope: "anthropic", failure: { class: "usage_limit", message: "limit", resetAt: far }, now: NOW_MS });
  check("transition: reset-too-far -> manual block + needs_attention", t.outcome === "needs_attention" && t.pauseEvent.state === "manual_block" && t.pauseEvent.reason === "reset_too_far" && t.lanePatch.reason === "reset_too_far" && t.lanePatch.quotaBlockedUntil === far);
  // hard quota
  t = quotaFailureTransition({ laneState: {}, policy, lane: "w1", scope: "openai", failure: { class: "quota_exhausted", message: "credits" }, now: NOW_MS });
  check("transition: quota_exhausted -> manual block + needs_attention", t.outcome === "needs_attention" && t.pauseEvent.state === "manual_block" && t.lanePatch.reason === "quota_exhausted");
  // autoResume false
  t = quotaFailureTransition({ laneState: {}, policy: defaultPolicy({ quotaAutoResume: false }), lane: "w1", scope: "anthropic", failure, now: NOW_MS });
  check("transition: quotaAutoResume false records pause but needs_attention", t.outcome === "needs_attention" && t.lanePatch.reason === "quota_auto_resume_disabled" && t.pauseEvent.state === "auto_paused");
  // respectProviderLimits false
  t = quotaFailureTransition({ laneState: {}, policy: defaultPolicy({ respectProviderLimits: false }), lane: "w1", scope: "anthropic", failure, now: NOW_MS });
  check("transition: respectProviderLimits false bypasses with no pause", t.outcome === "bypass" && t.pauseEvent === null);
  // permanent classes
  for (const [c, expectedReason] of [["auth_error", "auth_error"], ["configuration_error", "configuration_error"], ["session_error", "session_error"]]) {
    t = quotaFailureTransition({ laneState: { quotaFailures: 2 }, policy, lane: "w1", scope: "anthropic", failure: { class: c, message: c }, now: NOW_MS });
    check(`transition: ${c} -> needs_attention no pause, quota counters untouched`, t.outcome === "needs_attention" && t.lanePatch.phase === "needs_attention" && t.pauseEvent === null && t.lanePatch.quotaFailures === undefined && t.lanePatch.reason === expectedReason);
  }
  t = quotaFailureTransition({ laneState: {}, policy, lane: "w1", scope: "anthropic", failure: { class: "provider_transient", message: "503" }, now: NOW_MS });
  check("transition: provider_transient bypasses quota path", t.outcome === "bypass" && t.pauseEvent === null);
  // existing longer pause never shortened; existing manual block preserved in lane wait computation
  const longer = new Date(Date.parse(reset) + 3600000).toISOString();
  t = quotaFailureTransition({ laneState: {}, policy, lane: "w1", scope: "anthropic", failure, now: NOW_MS, scopePause: { active: true, state: "auto_paused", pausedUntil: longer, manualRequired: false } });
  check("transition: existing longer pause determines lane next attempt", Date.parse(t.lanePatch.quotaBlockedUntil) === Date.parse(longer) && Date.parse(t.lanePatch.nextAttemptAt) === Date.parse(longer) + jitter);
  check("transition: policy default maxQuotaFailures 4", DEFAULT_POLICY.maxQuotaFailures === 4);

  // budget/deadline is planner-owned; helper exposes reset info for operator status
  check("transition: reported reset fields preserved", t.lanePatch.resetAt === reset || t.lanePatch.reason === "provider_limit");
}

// ================= pause store =================
{
  const root = mk();
  const d = ensureBoard(path.join(root, ".crewbus"));
  check("store: empty file reads as empty", readProviderLimits(d).scopes && Object.keys(readProviderLimits(d).scopes).length === 0 && isScopePaused(d, "anthropic", NOW_MS) === false);
  const ev1 = { scope: "anthropic", pausedUntil: "2026-12-30T05:00:30.000Z", state: "auto_paused", reason: "usage_limit", resetSource: "explicit", lane: "w1", runId: "run-1", class: "usage_limit", code: "rate_limit_error", message: "redacted", resetAt: "2026-12-30T05:00:00.000Z" };
  let m = mergeProviderLimitFailure(d, ev1, { now: NOW_MS });
  check("store: merge creates scope entry", m.entry.state === "auto_paused" && m.entry.pausedUntil === ev1.pausedUntil && m.entry.failures === 1 && m.entry.lastFailure.runId === "run-1");
  check("store: lock path is hashed provider-<sha256>", path.basename(providerScopeLockPath(d, "anthropic")).startsWith("provider-") && path.basename(providerScopeLockPath(d, "anthropic")).length <= 64 && /^[a-f0-9]+$/.test(path.basename(providerScopeLockPath(d, "anthropic")).slice("provider-".length)));
  let sp = scopePause(d, "anthropic", NOW_MS);
  check("store: active pause detected", sp && sp.active && sp.state === "auto_paused" && isScopePaused(d, "anthropic", NOW_MS));
  // shorter reset never shortens
  m = mergeProviderLimitFailure(d, { ...ev1, pausedUntil: "2026-12-30T04:00:30.000Z", resetAt: "2026-12-30T04:00:00.000Z", lane: "w2", runId: "run-2" }, { now: NOW_MS });
  check("store: shorter reset never shortens pause", m.entry.pausedUntil === ev1.pausedUntil && m.entry.failures === 2 && m.entry.lastFailure.lane === "w2");
  // longer extends
  m = mergeProviderLimitFailure(d, { ...ev1, pausedUntil: "2026-12-30T06:00:30.000Z", resetAt: "2026-12-30T06:00:00.000Z", lane: "w3", runId: "run-3" }, { now: NOW_MS });
  check("store: longer reset extends pause (max-merge)", m.entry.pausedUntil === "2026-12-30T06:00:30.000Z" && m.entry.failures === 3);
  // manual block not cleared by automatic event
  m = mergeProviderLimitFailure(d, { scope: "anthropic", state: "manual_block", reason: "quota_exhausted", manualRequired: true, lane: "w1", runId: "run-h", class: "quota_exhausted", message: "credits" }, { now: NOW_MS });
  check("store: hard event creates manual_block", m.entry.state === "manual_block" && m.entry.manualRequired === true && m.entry.reason === "quota_exhausted");
  m = mergeProviderLimitFailure(d, { ...ev1, pausedUntil: "2026-12-30T09:00:30.000Z", lane: "w4", runId: "run-4" }, { now: NOW_MS });
  check("store: automatic event never clears manual_block", m.entry.state === "manual_block" && m.entry.reason === "quota_exhausted");
  check("store: manual block active regardless of time", isScopePaused(d, "anthropic", Date.parse("2027-01-01T00:00:00Z")) === true && scopePause(d, "anthropic", NOW_MS).manual === true);
  // expired automatic pause ignored and pruned
  mergeProviderLimitFailure(d, { scope: "openai", pausedUntil: "2026-12-30T00:10:00.000Z", state: "auto_paused", reason: "usage_limit", lane: "x1", class: "usage_limit", message: "rate" }, { now: NOW_MS });
  check("store: active before expiry", isScopePaused(d, "openai", NOW_MS) === true);
  check("store: expired automatic pause ignored", isScopePaused(d, "openai", NOW_MS + 20 * 60000) === false);
  const pruned = pruneExpiredLimits(d, { now: NOW_MS + 20 * 60000 });
  check("store: prune removes expired auto, keeps manual", pruned.pruned.includes("openai") && !readProviderLimits(d).scopes.openai && readProviderLimits(d).scopes.anthropic.state === "manual_block");
  // list reports expired without mutation
  mergeProviderLimitFailure(d, { scope: "xai", pausedUntil: "2026-12-30T00:10:00.000Z", state: "auto_paused", reason: "usage_limit", lane: "g1", class: "usage_limit", message: "rate" }, { now: NOW_MS });
  const list = listProviderLimits(d, { now: NOW_MS + 20 * 60000 });
  const xai = list.scopes.find((s) => s.scope === "xai");
  check("store: list shows expired scope read-only", xai && xai.state === "expired" && xai.expired === true && readProviderLimits(d).scopes.xai);
  // clear
  const cleared = clearProviderLimit(d, "anthropic", { reason: "operator reset", by: "tester", now: NOW_MS });
  check("store: clear removes scope and reports prior", cleared.cleared === true && cleared.previous.state === "manual_block" && !readProviderLimits(d).scopes.anthropic && isScopePaused(d, "anthropic", NOW_MS) === false);
  check("store: clear missing reports not cleared", clearProviderLimit(d, "anthropic", { now: NOW_MS }).cleared === false);
  check("store: invalid scope rejected", (() => { try { clearProviderLimit(d, "../x"); return false; } catch (e) { return e.code === "EINVAL"; } })());
  // blocked-lane query
  const blocked = blockedLanesForScope([], [{ crewId: "c1", lanes: { w1: { phase: "quota_blocked", quotaScope: "openai", quotaFailures: 2, nextAttemptAt: new Date(NOW_MS).toISOString() } } }], "openai", NOW_MS);
  check("store: blocked lanes query", blocked.length === 1 && blocked[0].lane === "w1" && blocked[0].expired === true);
  // concurrency across scopes: all merges preserved (global file lock)
  const MOD_URL = pathToFileURL(path.resolve("bin/lib/provider-limits.js")).href;
  const workerCode = (sc) => `
    import { mergeProviderLimitFailure } from ${JSON.stringify(MOD_URL)};
    const d = { root: ${JSON.stringify(d.root)}, locks: ${JSON.stringify(d.locks)} };
    mergeProviderLimitFailure(d, { scope: ${JSON.stringify(sc)}, pausedUntil: "2026-12-30T05:00:30.000Z", state: "auto_paused", reason: "usage_limit", lane: "w-${sc}", class: "usage_limit", message: "rate" }, { now: ${NOW_MS} });
  `;
  const scopes = ["s1", "s2", "s3", "s4", "s5"];
  const procs = scopes.map((sc) => spawn(process.execPath, ["--input-type=module", "-e", workerCode(sc)], { stdio: "pipe" }));
  const codes = await Promise.all(procs.map((p) => new Promise((res) => p.on("close", res))));
  const after = readProviderLimits(d);
  check("store: concurrent different-scope merges lose nothing", codes.every((x) => x === 0) && scopes.every((sc) => after.scopes[sc]));
  // concurrent same-scope max merge
  const raceCode = (iso) => `
    import { mergeProviderLimitFailure } from ${JSON.stringify(MOD_URL)};
    const d = { root: ${JSON.stringify(d.root)}, locks: ${JSON.stringify(d.locks)} };
    for (let i = 0; i < 4; i++) mergeProviderLimitFailure(d, { scope: "race", pausedUntil: ${JSON.stringify(iso)}, state: "auto_paused", reason: "usage_limit", lane: "w", class: "usage_limit", message: "rate" }, { now: ${NOW_MS} });
  `;
  const rp = [raceCode("2026-12-30T03:00:30.000Z"), raceCode("2026-12-30T07:00:30.000Z")].map((code) => spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "pipe" }));
  await Promise.all(rp.map((p) => new Promise((res) => p.on("close", res))));
  check("store: concurrent same-scope max-merge keeps longest + all failures", readProviderLimits(d).scopes.race.pausedUntil === "2026-12-30T07:00:30.000Z" && readProviderLimits(d).scopes.race.failures === 8);

  // long-future automatic pause -> reset_too_far manual block + warning on read/list
  const p = path.join(d.root, "supervisor", "provider-limits.json");
  fs.writeFileSync(p, JSON.stringify({ version: 1, updatedAt: NOW, scopes: { jump: { state: "auto_paused", pausedUntil: new Date(NOW_MS + 30 * 86400000).toISOString(), reason: "usage_limit", failures: 1 } } }));
  const rj = readProviderLimitsDetailed(d, { now: NOW_MS, maxQuotaWaitMs: 7 * 86400000, quarantine: false });
  check("store: load treats far-future auto pause as reset_too_far manual block", rj.doc.scopes.jump.state === "manual_block" && rj.doc.scopes.jump.reason === "reset_too_far" && rj.warnings.some((w) => /reset_too_far/.test(w)));
  check("store: scopePause reports manual reset_too_far", scopePause(d, "jump", NOW_MS, { maxQuotaWaitMs: 7 * 86400000 })?.manual === true);
  // corrupt quarantine
  fs.writeFileSync(p, "{ broken");
  const rc = readProviderLimitsDetailed(d, { now: NOW_MS, quarantine: true });
  check("store: corrupt file quarantined + treated as no pause", rc.corrupt === true && rc.quarantined === true && Object.keys(rc.doc.scopes).length === 0 && fs.readdirSync(path.dirname(p)).some((f) => f.startsWith("provider-limits.json.corrupt-")) && !fs.existsSync(p));
  // oversized quarantine
  fs.writeFileSync(p, "x".repeat(1024 * 1024 + 10));
  const ro = readProviderLimitsDetailed(d, { now: NOW_MS, quarantine: true });
  check("store: oversized file quarantined + no pause", ro.corrupt === true && ro.quarantined === true && ro.warnings.some((w) => /oversized/.test(w)));
  // sanitize persisted messages: merge with raw tokens never persists them
  mergeProviderLimitFailure(d, { scope: "anthropic", pausedUntil: "2026-12-30T05:00:30.000Z", state: "auto_paused", reason: "usage_limit", lane: "w1", class: "usage_limit", message: "Authorization: Bearer sk-supersecret1234567890" }, { now: NOW_MS });
  const raw = fs.readFileSync(p, "utf8");
  check("store: persisted lastFailure message is sanitized", !raw.includes("sk-supersecret") && /\[REDACTED\]/.test(raw));
  // malicious scope rejected before lock path creation
  check("store: scope traversal rejected by withProviderLimitLock", (() => { try { withProviderLimitLock(d, "../../evil", () => {}); return false; } catch { return true; } })());
  cleanup(root);
}

if (failures) process.exit(1);
console.log("provider-limits: all green");
