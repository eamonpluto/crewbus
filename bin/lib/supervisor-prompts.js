// bin/lib/supervisor-prompts.js — pure, bounded rehydration prompts for the
// deterministic supervisor's fresh restarts. No board IO, no secrets, no raw
// provider transcripts or failure messages. Node >= 18, zero-dependency.

import { ORCHESTRATOR_NAME } from "./identity.js";
import { sanitizeProviderMessage } from "./provider-errors.js";

const MAX_CREWS = 12;
const MAX_WORKERS_PER_CREW = 20;
const MAX_APPROVALS = 10;
const MAX_SCOPES = 16;
const MAX_CHECKPOINTS = 6;

function clip(s, n) {
  const str = String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (str.length <= n) return str;
  return str.slice(0, Math.max(0, n - 1)) + "…";
}

function oneLine(s, n) {
  return clip(s, n);
}

function isoOrNull(v) {
  if (!v) return null;
  const t = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function workerLine(w, laneState) {
  if (!w || !w.name) return null;
  const phase = laneState && laneState.phase ? laneState.phase : (w.desired || "pending");
  const bits = [w.name, phase];
  if (w.desired) bits.push(`desired=${w.desired}`);
  if (w.harness) bits.push(`[${w.harness}]`);
  if (w.briefId) bits.push(`brief=${clip(w.briefId, 80)}`);
  if (laneState && laneState.quotaScope && laneState.phase === "quota_blocked") bits.push(`scope=${laneState.quotaScope}`);
  if (laneState && laneState.quotaFailures) bits.push(`quotaFailures=${laneState.quotaFailures}`);
  if (laneState && laneState.nextAttemptAt) bits.push(`next=${isoOrNull(laneState.nextAttemptAt)}`);
  if (laneState && laneState.lastError && phase === "needs_attention") bits.push(`error=${clip(laneState.lastError, 120)}`);
  return bits.join(" ");
}

function providerLimitLines(providerLimits, now) {
  let scopes = [];
  if (Array.isArray(providerLimits)) scopes = providerLimits;
  else if (providerLimits && Array.isArray(providerLimits.scopes)) scopes = providerLimits.scopes;
  else if (providerLimits && providerLimits.scopes && typeof providerLimits.scopes === "object") {
    scopes = Object.entries(providerLimits.scopes).map(([scope, e]) => ({ scope, ...(e || {}) }));
  } else if (providerLimits && typeof providerLimits === "object") {
    scopes = Object.entries(providerLimits).map(([scope, e]) => ({ scope, ...(e || {}) }));
  }
  const lines = [];
  for (const raw of scopes) {
    if (!raw || !raw.scope) continue;
    const state = raw.state || "auto_paused";
    if (state === "expired") continue;
    if (state === "auto_paused" && raw.pausedUntil) {
      const t = Date.parse(raw.pausedUntil);
      if (Number.isFinite(t) && t <= now) continue;
    }
    const parts = [`scope ${clip(raw.scope, 64)}: ${clip(state, 24)}`];
    if (raw.pausedUntil) parts.push(`until=${isoOrNull(raw.pausedUntil)}`);
    if (raw.reason) parts.push(`reason=${clip(raw.reason, 60)}`);
    if (raw.resetSource) parts.push(`resetSource=${clip(raw.resetSource, 24)}`);
    if (raw.failures) parts.push(`failures=${Number(raw.failures) || 0}`);
    lines.push(parts.join(" "));
    if (lines.length >= MAX_SCOPES) { lines.push(`… more scopes omitted — run crewbus supervisor limits`); break; }
  }
  return lines;
}

function approvalLines(pendingApprovals) {
  const arr = Array.isArray(pendingApprovals) ? pendingApprovals : [];
  const out = [];
  for (const a of arr.slice(0, MAX_APPROVALS)) {
    if (!a) continue;
    if (typeof a === "string") { out.push(`- ${clip(a, 220)}`); continue; }
    const bits = [];
    if (a.from) bits.push(String(a.from));
    if (a.id) bits.push(`msg ${String(a.id)}`);
    if (a.subject) bits.push(`"${clip(a.subject, 120)}"`);
    else if (a.body) bits.push(clip(a.body, 160));
    if (a.at) bits.push(`at=${isoOrNull(a.at) || clip(a.at, 40)}`);
    if (bits.length) out.push(`- ${bits.join(" — ")}`);
  }
  if (arr.length > MAX_APPROVALS) out.push(`- … ${arr.length - MAX_APPROVALS} more pending approvals (crewbus approvals list)`);
  return out;
}

function crewBlocks(crews, lanes) {
  const out = [];
  const list = Array.isArray(crews) ? crews : [];
  for (const c of list.slice(0, MAX_CREWS)) {
    if (!c || typeof c !== "object") continue;
    const id = c.id || c.crewId || "unknown";
    const header = [`Crew ${clip(id, 128)}`, c.kind ? `kind=${clip(c.kind, 24)}` : null, c.state ? `state=${clip(c.state, 24)}` : null].filter(Boolean).join(" — ");
    out.push(header);
    if (c.mission && (c.mission.subject || c.mission.body)) {
      const subj = c.mission.subject ? clip(c.mission.subject, 160) : "(no subject)";
      const body = c.mission.body ? clip(c.mission.body, 700) : "";
      out.push(`  Mission: ${subj}${body ? ` — ${body}` : ""}`);
    } else if (c.missionSubject) {
      out.push(`  Mission: ${clip(c.missionSubject, 400)}`);
    }
    const laneMap = (lanes && (lanes[id] || (lanes.crews && lanes.crews[id]))) || c.lanes || {};
    const workers = Array.isArray(c.workers) ? c.workers : [];
    if (workers.length === 0) out.push("  Workers: (none)");
    else {
      const shown = workers.slice(0, MAX_WORKERS_PER_CREW);
      for (const w of shown) {
        const line = workerLine(w, laneMap && laneMap[w.name]);
        if (line) out.push(`  - ${line}`);
      }
      if (workers.length > shown.length) out.push(`  - … ${workers.length - shown.length} more workers (crewbus supervisor status)`);
    }
    const cps = c.checkpoints || [];
    if (Array.isArray(cps) && cps.length) {
      for (const cp of cps.slice(-3)) {
        if (!cp) continue;
        const who = cp.from || cp.lane || "worker";
        const text = cp.body || cp.summary || "";
        out.push(`  checkpoint ${who}: ${clip(text, 220)}`);
      }
    }
  }
  if (list.length > MAX_CREWS) out.push(`… ${list.length - MAX_CREWS} more crews omitted — run crewbus supervisor status`);
  return out;
}

function supervisorRules() {
  return [
    "Supervisor behavior (deterministic CrewBus supervisor):",
    "- A local supervisor daemon owns process liveness and automatic respawns for managed lanes.",
    "- Do not race it with manual `crewbus respawn` calls for managed lanes; inspect `crewbus supervisor status` (JSON with --json) to see phase, attempts, next retry, failure class, quota scope/failures.",
    "- Provider pauses are supervisor-owned: `crewbus supervisor limits` lists active scopes and reset/fallback times. A lane in `quota_blocked` is waiting for a provider reset, not dead — do not respawn or spawn lanes against a paused scope and do not try to bypass waits. Different provider scopes are unaffected.",
    "- Supervise work in `crewbus supervisor status`: triage, approvals, verification, and reporting remain yours. Keep polling inbox and checkpoints.",
    "- If a lane is sticky `needs_attention` (auth/config/session/hard-quota/cap), surface it to the operator; do not silently discard session context.",
    "- When a crew is finished (all lanes have final reports or a deliberate stand-down), mark it complete for every crew id before exiting: `crewbus supervisor complete --from orchestrator --crew <id> --summary \"...\"`.",
    "- Exiting while active managed crews remain without marking them complete is treated as a crash and the supervisor will restart you. When no active orchestrated crews remain, exiting is final and you will not be restarted.",
  ];
}

function completionLines(crewIds) {
  const ids = Array.isArray(crewIds) ? crewIds.filter(Boolean) : [];
  if (ids.length === 0) return ["Completion command (use the crew id from status): `crewbus supervisor complete --from orchestrator --crew <id> --summary \"...\"`"];
  return ids.slice(0, MAX_CREWS).map((id) => `Complete when finished: crewbus supervisor complete --from orchestrator --crew ${clip(id, 128)} --summary "..."`);
}

function renderPrompt({
  mode, name, crews, lanes, pendingApprovals, providerLimits, cwd, root,
  supervisorActive, tokenFile, crewId, crewIds, reason, attempt, now,
}) {
  const me = String(name || ORCHESTRATOR_NAME);
  const nowMs = typeof now === "number" ? now : (now ? Date.parse(now) : Date.now());
  const activeCrews = (Array.isArray(crews) ? crews : []).filter((c) => c && (c.state === undefined || c.state === "active"));
  const ids = Array.isArray(crewIds) && crewIds.length
    ? crewIds
    : (crewId ? [crewId] : activeCrews.map((c) => c.id).filter(Boolean));
  const tokenPath = tokenFile || `logs/${me}.token`;
  const lines = [];
  if (mode === "catchup") {
    lines.push(`Supervisor catch-up for '${me}' on crewbus (board: ${root || "(board root unknown)"}) — your prior session is being resumed after ${clip(reason || "an exit or restart", 100)}${attempt ? ` (attempt ${Number(attempt) || 1})` : ""}.`);
  } else {
    lines.push(`You are '${me}' on crewbus (board: ${root || "(board root unknown)"}) — the board orchestrator, restarted fresh by the supervisor after ${clip(reason || "a crash, reboot, or lost session", 100)}${attempt ? ` (attempt ${Number(attempt) || 1})` : ""}.`);
  }
  lines.push(`Your identity: token saved at ${tokenPath} — read it into CREWBUS_TOKEN at the top of each shell that sends (PowerShell: $env:CREWBUS_TOKEN = Get-Content ${tokenPath}). All sends run as --from ${me}. Never re-register over your own name.`);
  lines.push(`Working directory: ${clip(cwd || "(inherited cwd)", 400)}. Supervisor: ${supervisorActive === false ? "not currently reporting a live lease — inspect status and warn the operator" : "active (lease held)"}. Current time: ${new Date(nowMs).toISOString()}.`);
  if (ids.length) lines.push(`Active crew id(s): ${ids.slice(0, MAX_CREWS).map((x) => clip(x, 128)).join(", ")}${ids.length > MAX_CREWS ? ` (+${ids.length - MAX_CREWS} more)` : ""}`);
  lines.push("");
  lines.push(mode === "catchup" ? "Board state since you were away:" : "Board state to pick up from:");
  const blocks = crewBlocks(activeCrews.length ? activeCrews : (Array.isArray(crews) ? crews : []), lanes);
  if (blocks.length === 0) lines.push("- No active crews in the manifest snapshot.");
  else lines.push(...blocks);
  lines.push("");
  const pauses = providerLimitLines(providerLimits, nowMs);
  if (pauses.length) {
    lines.push("Provider pauses (shared local pause state; live lanes are not killed):");
    lines.push(...pauses.map((l) => `- ${l}`));
  } else {
    lines.push("Provider pauses: none active.");
  }
  const apps = approvalLines(pendingApprovals);
  if (apps.length) {
    lines.push("");
    lines.push("Pending approvals (answer on the worker's thread; silence past timeout is deny):");
    lines.push(...apps);
  }
  lines.push("");
  lines.push("Your first moves:");
  lines.push(`1. Read unread DMs: crewbus inbox --from ${me} --unacked --digest (full read on hits).`);
  lines.push(`2. Check health and limits: crewbus supervisor status --json; crewbus supervisor limits --json.`);
  lines.push(`3. Read open checkpoints referenced above and inspect worker logs only when needed; avoid dumping huge transcripts into context.`);
  lines.push(`4. Continue triage, approvals, verification, and reporting. Do not change worker missions verbatim.`);
  lines.push("");
  lines.push(...supervisorRules());
  lines.push("");
  lines.push(...completionLines(ids));
  lines.push("Never post secrets — reference their location instead.");
  const text = lines.join("\n");
  // Hard cap so a hostile manifest cannot blow the prompt/context window.
  const MAX_PROMPT = 24000;
  return text.length > MAX_PROMPT ? text.slice(0, MAX_PROMPT - 1) + "…" : text;
}

export function buildOrchestratorRehydrationPrompt(opts = {}) {
  return renderPrompt({ ...opts, mode: "fresh" });
}

export function buildOrchestratorCatchupBrief(opts = {}) {
  return renderPrompt({ ...opts, mode: "catchup" });
}

export function buildWorkerRehydrationPrompt({ manifest, worker, checkpoints, root } = {}) {
  const m = manifest || {};
  const w = worker || {};
  const me = String(w.name || "worker");
  const orch = ORCHESTRATOR_NAME;
  const replyId = w.briefId || w.id || "(brief id unknown — see crewbus supervisor status)";
  const crewId = m.id || "(crew id unknown)";
  const mission = m.mission || {};
  const subject = mission.subject || w.subject || "";
  const body = mission.body || w.body || "(original mission body unavailable — read the board brief/checkpoint history)";
  const lines = [];
  lines.push(`You are '${me}' on crewbus (board: ${root || "(board root unknown)"}), re-launched fresh by the deterministic supervisor for crew ${clip(crewId, 128)} after the original prompt file or session was unavailable.`);
  lines.push(`Your original prompt/log may have been pruned; this rehydration prompt preserves the mission, brief thread, and checkpoint context.`);
  lines.push("");
  lines.push(`Mission${subject ? ` — ${clip(subject, 200)}` : ""}:`);
  clip(body, 6000).split(/\n+/).forEach((l) => lines.push(l));
  lines.push("");
  lines.push(`Crew: ${clip(crewId, 128)}${m.kind ? ` (${clip(m.kind, 24)})` : ""}`);
  lines.push(`Brief id (reply thread): ${clip(replyId, 160)}`);
  lines.push(`Reply target: ${orch} — send finals and checkpoints to EXACTLY --to ${orch} --reply ${clip(replyId, 160)}.`);
  if (w.harness) lines.push(`Harness: ${clip(w.harness, 40)}${w.model ? ` model ${clip(w.model, 100)}` : ""}${w.reasoning ? ` reasoning ${clip(w.reasoning, 40)}` : ""}`);
  if (w.budgetTokens !== undefined || w.budgetMinutes !== undefined || w.deadlineAt) {
    lines.push(`Budget:${w.budgetTokens !== undefined ? ` ~${w.budgetTokens} tokens` : ""}${w.budgetMinutes !== undefined ? ` / ${w.budgetMinutes} minutes` : ""}${w.deadlineAt ? ` / deadline ${clip(w.deadlineAt, 60)}` : ""}.`);
  }
  const cps = Array.isArray(checkpoints) ? checkpoints.slice(-MAX_CHECKPOINTS) : [];
  if (cps.length) {
    lines.push("");
    lines.push("Checkpoint source (latest progress from the board; re-read the full thread for detail):");
    for (const cp of cps) {
      if (!cp) continue;
      const who = cp.from || me;
      const at = cp.at ? ` at ${clip(cp.at, 40)}` : "";
      lines.push(`- ${who}${at}: ${clip(cp.body || cp.text || cp, 400)}`);
    }
  } else {
    lines.push("");
    lines.push("Checkpoints: none found on the board yet — inspect crewbus inbox and the board artifacts before repeating risky work.");
  }
  lines.push("");
  lines.push("Protocol:");
  lines.push(`0. Claim/reuse your identity: if logs/${me}.token exists, read it into CREWBUS_TOKEN; never re-register over your own name.`);
  lines.push(`1. Continue from the checkpoints instead of restarting completed work; verify file state before re-applying side effects.`);
  lines.push(`2. Checkpoint every few steps: crewbus send --from ${me} --to ${orch} --reply ${clip(replyId, 160)} --checkpoint --body "done X / next Y".`);
  lines.push(`3. When done or blocked, DM the final summary: crewbus send --from ${me} --to ${orch} --reply ${clip(replyId, 160)} --body "..."`);
  lines.push("4. Never post secrets — reference their location instead.");
  const text = lines.join("\n");
  const MAX_PROMPT = 18000;
  return text.length > MAX_PROMPT ? text.slice(0, MAX_PROMPT - 1) + "…" : text;
}
