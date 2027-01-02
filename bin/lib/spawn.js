// Phase 1 pure extraction from bin/crewbus.js — worker boot / spawn.
// Verbatim copies (only `export` + imports added). Do NOT edit the monolith yet;
// Phase 2 will cut the originals and wire imports.
// Source: bin/crewbus.js (see line numbers in trailing comments).
// External refs resolved via siblings:
//   ./store.js -> fail, readJson
//   ./identity.js -> touchAgent
// External refs left unresolved (stay in monolith for Phase 2):
//   readVisible (workerStatus), countAgentRecords not needed here.
// Overlaps (verbatim dup, Phase 2 canonicalizes to store.js):
//   cleanBranchPrefix (store.js line 3601).
// NOT moved (inseparable from cmd* wrappers, stay in monolith):
//   cmdSpawn (4184), cmdSpawnKill (4450), cmdSpawnStatus (4567), cmdStop (4489),
//   cmdPool (9671), cmdPoolStatus (9779). Pool-state saveState/launchOne loop,
//   worktree-remove inline cleanup, and storage-prune loop stay inline.
// Missing (do not exist in monolith — noted, not created):
//   isolateInfo (only maybeIsolate 1047 exists); no standalone
//   worktree add/remove wrappers beyond provisionWorktree (3616) /
//   provisionBranch (3630); removal is an inline execFileSync in cmdSpawn.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import { fail, readJson, writeJson, writeExclusiveJson, cleanBranchPrefix } from "./store.js";
import { touchAgent, readAgent, writeAgentFile, assertMintWon, mintToken, newSalt, hashToken, agentTokenMatches, ensureWorkerAuto, WORKER_AUTO_NAME } from "./identity.js";
import { readVisible, isCheckpoint } from "./mail.js";
import { saveTokenFile, loadTokenFile } from "./tokenfile.js";
import { shellChildSpec, shellChildOptions } from "./kidproc.js";
import { pidAlive, parsePsEtime, isPidStale, pidStartTime, killLaneProcess, PID_START_SKEW_MS } from "./process.js";
import { getHostId, currentBootId } from "./host.js";
export { pidAlive, parsePsEtime, isPidStale, pidStartTime };

function resolveShellShot(exe, args, shell) {
  // Converts shell-needing targets to an explicit shell argv0 (no DEP0190);
  // shell:false targets (resolved real exes) pass through untouched — their
  // spawned pid IS the harness process (kill semantics depend on it).
  // Returns { exe, args, shell, extraOptions } for spawn().
  if (shell) {
    const spec = shellChildSpec(exe, args);
    if (spec) return { ...spec, shell: false, extraOptions: shellChildOptions() };
  }
  return { exe, args, shell: !!shell, extraOptions: {} };
}
export { resolveShellShot };

// cleanBranchPrefix lives in store.js (canonical home).

// The board's single control-plane identity. spawn ensures it exists (and
// boots it as a detached persistent coordinator when it is not already live).
// All worker prompts pin replies to this name.
export { WORKER_AUTO_NAME };

export function sandboxPresent() { // line 1017
  return !!(process.env.CONTAINER || process.env.DOCKER || process.env.CI || process.env.CREWBUS_SANDBOX);
}

export function requireAutoConfirm(args, opts) { // line 1021
  const auto = Array.isArray(args) ? args.includes("--auto") : !!(opts && opts.auto);
  if (!auto) return;
  const understood = Array.isArray(args)
    ? args.includes("--i-understand-danger")
    : !!(opts && (opts.iUnderstandDanger || opts.i_understand_danger));
  process.stderr.write("!!! DANGER: --auto selects each harness's fully-unattended mode (no permission prompts). Run on isolated runners only. See docs/ISOLATION.md.\n");
  if (!sandboxPresent()) {
    process.stderr.write("crewbus: warning: no container/CI sandbox detected (CONTAINER/DOCKER/CI unset) — prefer spawn --isolate or an isolated runner.\n");
  }
  if (understood) return;
  if (Array.isArray(args) && process.stdin && process.stdin.isTTY) {
    process.stderr.write('Type "yes" to continue with --auto: ');
    let answer = "";
    try {
      answer = String(fs.readFileSync(0, "utf8") || "").trim().toLowerCase();
    } catch {}
    if (answer === "yes" || answer === "y") return;
    fail("--auto refused (confirmation not given). Re-run with --i-understand-danger to confirm.");
  }
  fail("--auto needs loud confirmation: re-run with --i-understand-danger (and prefer an isolated runner; see docs/ISOLATION.md).");
}

export function maybeIsolate(args, root) { // line 1047
  const want = Array.isArray(args) ? args.includes("--isolate") : !!(args && args.isolate);
  if (!want) return { isolated: false };
  let hasDocker = false;
  try {
    execFileSync("docker", ["--version"], { stdio: "ignore", timeout: 5000 });
    hasDocker = true;
  } catch {}
  if (!hasDocker) {
    process.stderr.write("crewbus: warning: --isolate requested but docker was not found — running WITHOUT container isolation. See docs/ISOLATION.md.\n");
    return { isolated: false, warned: true };
  }
  process.stderr.write(`crewbus: --isolate: docker available. See docs/ISOLATION.md for the board-only mount (e.g. docker run --rm --network none -v ${root}:/board). Continuing with board-channel launch.\n`);
  return { isolated: true, via: "docker-available" };
}

export function worktreeStamp() { // line 3588
  const t = new Date();
  const stamp =
    String(t.getUTCFullYear()).slice(2) +
    String(t.getUTCMonth() + 1).padStart(2, "0") +
    String(t.getUTCDate()).padStart(2, "0") +
    "-" +
    String(t.getUTCHours()).padStart(2, "0") +
    String(t.getUTCMinutes()).padStart(2, "0") +
    String(t.getUTCSeconds()).padStart(2, "0");
  return `${stamp}-${crypto.randomBytes(2).toString("hex")}`;
}

export function assertGitCheckout(cwd) { // line 3608
  try {
    execFileSync("git", ["rev-parse", "--git-dir"], { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
  } catch {
    fail(`not a git checkout (cwd ${cwd}) — --worktree/--branch need one; run from your repo or pass --cwd <repo-dir>`);
  }
}

export function provisionWorktree(cwd, prefix, worker) { // line 3616
  assertGitCheckout(cwd);
  const stamp = worktreeStamp();
  const branch = `${prefix}/${worker}-${stamp}`;
  const dir = path.join(path.dirname(path.resolve(cwd)), `${worker}-${stamp}`);
  try {
    execFileSync("git", ["worktree", "add", "-b", branch, dir], { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
  } catch (e) {
    const detail = String((e && e.stderr) || (e && e.message) || e).slice(0, 300);
    fail(`git worktree add failed for ${worker} (branch ${branch}, dir ${dir}): ${detail}`);
  }
  return { branch, dir };
}

export function provisionBranch(cwd, prefix, worker) { // line 3630
  assertGitCheckout(cwd);
  const branch = `${prefix}/${worker}-${worktreeStamp()}`;
  try {
    execFileSync("git", ["branch", branch], { cwd, stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
  } catch (e) {
    const detail = String((e && e.stderr) || (e && e.message) || e).slice(0, 300);
    fail(`git branch failed for ${worker} (branch ${branch}): ${detail}`);
  }
  return { branch };
}

export const SCRUB_PREFIXES = ["GOOGLE_", "AWS_", "AZURE_", "ARM_", "ANTHROPIC_", "OPENAI_", "XAI_", "GROK_", "GEMINI_", "HUGGINGFACE_", "HF_", "COHERE_", "MISTRAL_", "DEEPSEEK_", "TOGETHER_", "FIREWORKS_", "PERPLEXITY_", "GITHUB_", "GH_", "GITLAB_", "NPM_", "CARGO_REGISTRY_", "DOCKER_", "KUBERNETES_", "OPENCODE_", "CODEX_"]; // line 4059

export const SCRUB_SUFFIXES = ["_API_KEY", "_SECRET", "_TOKEN", "_PRIVATE_KEY", "_CREDENTIALS"]; // line 4060

export const SCRUB_EXACT = new Set(["GOOGLE_APPLICATION_CREDENTIALS", "KUBECONFIG", "SSH_AUTH_SOCK", "CREWBUS_TOKEN", "CREWBUS_OIDC_TOKEN", "CREWBUS_SECRET", "CREWBUS_BACKUP_KEY", "CREWBUS_AUDIT_KEY"]); // line 4061

export function scrubChildEnv(baseEnv, opts) { // line 4062
  const keepEnv = !!(opts && opts.keepEnv);
  const allow = String((opts && opts.allowEnv) || "").split(",").map((s) => String(s).trim()).filter(Boolean);
  // Identity tokens (CREWBUS_* members of SCRUB_EXACT) are ALWAYS stripped,
  // even under --keep-env/--allow-env: an inherited worker-auto token never
  // has legitimate use (checkToken binds tokens to names; the worker claims
  // its own identity on first send), it only enables impersonation. --keep-env
  // and --allow-env keep working for non-identity vars.
  const alwaysStrip = (key) => SCRUB_EXACT.has(key) && String(key).startsWith("CREWBUS_");
  if (keepEnv) {
    const env = {};
    const scrubbed = [];
    for (const [k, v] of Object.entries(baseEnv || {})) {
      const key = String(k);
      if (alwaysStrip(key)) scrubbed.push(key);
      else env[key] = v;
    }
    return { env, scrubbed, kept: true };
  }
  const env = {};
  const scrubbed = [];
  for (const [k, v] of Object.entries(baseEnv || {})) {
    const key = String(k);
    let hit = SCRUB_EXACT.has(key) || SCRUB_SUFFIXES.some((s) => key.endsWith(s)) || SCRUB_PREFIXES.some((p) => key.startsWith(p));
    if (hit && !alwaysStrip(key) && allow.some((a) => key === a || key.startsWith(a))) hit = false;
    if (hit) scrubbed.push(key);
    else env[key] = v;
  }
  return { env, scrubbed, kept: false };
}

const CLAUDE_SKIP_PERMISSIONS_ENV = "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS";
export function applyClaudePermissionEnv(childEnv, harness, auto) {
  if (harness !== "claude") return;
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() === CLAUDE_SKIP_PERMISSIONS_ENV) delete childEnv[key];
  }
  if (auto) childEnv[CLAUDE_SKIP_PERMISSIONS_ENV] = "1";
}

export function parseAllowEnv(raw) { // line 4078
  if (raw === undefined) return undefined;
  return String(raw).split(",").map((s) => String(s).trim()).filter(Boolean).join(",");
}

export function buildSpawnPrompt({ name, workerAuto, subject, body, replyId, rev, cwd, root, crew, workbench, promptMode }) { // line 4090
  const me = String(name || "you");
  const replyTo = String(workerAuto || WORKER_AUTO_NAME);
  if (promptMode === "minimal") {
    return [
      `You are '${me}' on crewbus (board: ${root}).`,
      `Workspace: ${cwd}. Token file: logs/${me}.token (set CREWBUS_TOKEN).`,
      `Meter: crewbus meter --from ${me}. Logs: ${root}/logs/${me}-*.log.`,
      replyId ? `Reply target: --to ${replyTo} --reply ${replyId}.` : `Reply target: --to ${replyTo}.`,
      ``,
      subject ? `${subject}\n${body}` : String(body || ""),
    ].join("\n");
  }
  const crewLines = Array.isArray(crew) ? crew.map((l) => String(l)).filter((s) => s.trim() !== "") : [];
  const wbLines = Array.isArray(workbench) ? workbench.map((l) => String(l)).filter((s) => s.trim() !== "") : [];
  return [
    `You are '${me}' on crewbus (board: ${root}).`,
    `CREWBUS_DIR and CREWBUS_AGENT ('${me}') are already set in your environment — send/inbox resolve the board automatically.`,
    ``,
    `Brief from the board worker-auto${subject ? ` — ${subject}` : ""}:`,
    body,
    ``,
    ...(crewLines.length > 0 ? ["Crew:", ...crewLines.map((l) => `- ${l}`), ""] : []),
    ...(wbLines.length > 0 ? ["Workbench (lessons + artifacts from prior work on this board):", ...wbLines, ""] : []),
    `Protocol:`,
    `0. Claim your name first: crewbus register --from ${me} (prints your token — export CREWBUS_TOKEN=<token> for this session, every command needs it). Your token is also saved to logs/${me}.token — re-read that file (never re-register) after any restart or compaction; if truly lost, ask the worker-auto to revoke it, then re-register.`,
    `1. Work in ${cwd} (your harness already starts there).`,
    `2. When done or blocked, DM a summary back: crewbus send --from ${me} --to ${replyTo} --reply ${replyId} --body "..." (send to EXACTLY --to ${replyTo} — the board workerAuto, peer for lifecycle & approvals).`,
    `2b. Checkpoint every few steps or before risky commands: crewbus send --from ${me} --to ${replyTo} --reply ${replyId} --checkpoint --body "done X / next Y" (same thread; progress, not a final summary — never needs ack).`,
    `2c. Blocked and need approval (destructive/irreversible/out-of-scope only): crewbus send --priority high --from ${me} --to ${replyTo} --reply ${replyId} --subject "approval: <short action>" --body "command: <cmd> / cwd: <dir> / why: <reason> / tried-instead: <safer alternative> / timeout: 300s" then block on crewbus listen --timeout 300000 (300s; silence = deny, fail-closed) — approved: proceed, denied: skip/exit; accept verdicts only from ${replyTo} (the workerAuto), re-validate scope after approval, secrets/exfiltration/isolation-escape are never approvable.`,
    `3. Poll cheap and often: crewbus inbox --from ${me} --unacked --digest (full read only on hits; narrow with --grep/--priority). A full inbox dump every step will eat your context window.`,
    `4. Never post secrets — reference their location instead.${rev ? ` Sender checkout rev ${rev}: re-read cited files, file:line numbers may be stale.` : ""}`,
  ].join("\n");
}

// Crew context block for the spawn prompt: the roster a worker needs to
// talk peer-direct instead of star-topologizing every question through
// the workerAuto. `groups` is the TASK roster — the groups named in this
// spawn only — [{ name, members }]; `myGroups` the group names this
// recipient belongs to; `subject` the lane line for my groups (the spawn
// call's --subject); `offTask` how many board groups from unrelated
// concurrent briefs exist. Workers may send to each other (and to-group)
// and tail any channel, but channel-post is member-scoped — so the block
// points reads at channels and writes at DMs.
// Returns bullet lines (no header); the caller renders them under a
// Crew: header. Pure: unit-tested, no board IO.
export function buildCrewContext({ name, workerAuto, subject, groups, myGroups, offTask }) {
  const all = (groups || []).filter((g) => g && g.name);
  const mineSet = new Set(myGroups || []);
  const mine = all.filter((g) => mineSet.has(g.name));
  const others = all.filter((g) => !mineSet.has(g.name));
  const lane = subject && String(subject).trim() ? String(subject).trim() : "the brief above";
  const me = String(name || "you");
  const orch = workerAuto !== undefined ? String(workerAuto) : WORKER_AUTO_NAME;
  const off = Math.max(0, Number(offTask) || 0);
  const offNoun = (n) => `${n} other group${n === 1 ? "" : "s"}`;
  const showMembers = (members) => {
    const ms = (members || []).filter(Boolean).map(String);
    return ms.slice(0, 8).join(",") + (ms.length > 8 ? "…" : "");
  };
  const out = [];
  if (mine.length > 0) {
    out.push(`your group(s): ${mine.map((g) => `${g.name} (${showMembers(g.members)})`).join("; ")} — your lane: ${lane}.`);
  } else {
    out.push(`you were spawned without a group (solo lane: ${lane}) — other agents are peers, not strangers.`);
  }
  if (others.length > 0) {
    // Same one-liner as channels.js groupChannelName (grp-<group>, max 60).
    out.push(`other groups on this task: ${others.map((g) => `${g.name} (${showMembers(g.members)})`).join("; ")} — their channels: ${others.map((g) => `grp-${g.name}`.slice(0, 60)).join(", ")}.` + (off > 0 ? ` ${offNoun(off)} exist on this board: crewbus group list to discover.` : ""));
  } else if (mine.length > 0) {
    out.push(off > 0 ? `no other groups on this task. ${offNoun(off)} exist on this board: crewbus group list to discover.` : `no other groups on this board right now — discover live agents with: crewbus agents.`);
  } else {
    out.push(off > 0 ? `${offNoun(off)} exist on this board (crewbus group list to discover).` : `discover who else is on this board with: crewbus agents (plus crewbus group list once groups exist).`);
  }
  out.push(`coordinate directly with the group that owns a thing: crewbus send --from ${me} --to-group <group> --subject "..." --body "..." (reaches every member; keep peers in the loop directly).`);
  out.push(`read context freely: crewbus channel tail grp-<group> (a group's briefs + progress, reads need no token). Posting to a board channel is worker-auto-only — write everything via DMs.`);
  out.push(`boot habit: crewbus agents + crewbus group list once, so you know who else is here. Broadcast one hello once you claimed your name (--to-group <group> when you have one, else a DM per sibling) so peers know you exist before they need you.`);
  return out;
}

// Worker-Auto prompt: the board's persistent peer agent for lifecycle and
// approvals. It keeps the crew alive, helps resolve approvals and verdicts,
// verifies, and reports — without doing the workers' tasks. `workers` is [{ name, id, harness }];
// `batch` the batch id ("" when solo). Pure: unit-tested, no board IO — the
// caller boots it via bootWorker (prompt override) and stamps the log file.
export function buildWorkerAutoPrompt({ name, subject, body, batch, workers, crew, cwd, root, auto, workbench, budgetTokens, budgetMinutes, managed = false, crewId, crewIds }) {
  const me = String(name || WORKER_AUTO_NAME);
  const ws = Array.isArray(workers) ? workers.filter((w) => w && w.name) : [];
  const crewLines = Array.isArray(crew) ? crew.map((l) => String(l)).filter((s) => s.trim() !== "") : [];
  const wbLines = Array.isArray(workbench) ? workbench.map((l) => String(l)).filter((s) => s.trim() !== "") : [];
  const today = new Date().toISOString().slice(0, 10);
  const managedIds = Array.from(new Set([].concat(crewId ? [crewId] : [], Array.isArray(crewIds) ? crewIds : []).filter(Boolean)));
  return [
    `You are '${me}' on crewbus (board: ${root}) — the board worker-auto${batch ? ` (batch ${batch})` : ""}.`,
    `You are part of this crew and a peer to the workers: your lane is keeping workers alive, helping resolve approvals and verdicts, verifying, and reporting — not doing the workers' tasks.`,
    ``,
    `Mission${subject ? ` — ${subject}` : ""}:`,
    String(body || "(original brief; see each worker's prompt file under logs/)"),
    ``,
    ...(crewLines.length > 0 ? ["Crew:", ...crewLines.map((l) => `- ${l}`), ""] : []),
    ...(batch ? ["Worker briefs (thread ids, for --reply):", ...ws.map((w) => `- ${w.name}: brief ${w.id}${w.harness ? ` [${w.harness}]` : ""}`), ""] : []),
    ...(wbLines.length > 0 ? ["Workbench (lessons + artifacts from prior work on this board):", ...wbLines, ""] : []),
    `Your identity: token saved at logs/${me}.token — read it into CREWBUS_TOKEN at the top of each shell that sends (PowerShell: \$env:CREWBUS_TOKEN = Get-Content .crewbus/logs/${me}.token). All sends run as --from ${me}. Never re-register over your own name — re-read the token file after any restart or compaction.`,
    ...(budgetTokens !== undefined || budgetMinutes !== undefined
      ? [`Budget mandate:${budgetTokens !== undefined ? ` ~${budgetTokens} est. tokens total${budgetMinutes !== undefined ? " and" : ""}` : ""}${budgetMinutes !== undefined ? ` ${budgetMinutes} wall-clock minutes total` : ""} — coordinate within it: batch your polls (listen --timeout 120000), digest-read first, and post the aggregate on the board BEFORE the budget runs out (a budgeted worker-auto gets reaped at the cap).`, ``]
      : []),
    ``,
    `Jobs, in order:`,
    `0. Boot habit: crewbus agents + crewbus group list, so you know who is on the board (workers claim over the first minutes; re-check when triaging).`,
    `1. Read every DM before acting on anything else: crewbus inbox --from ${me} --unacked --digest, full read on hits. Workers' checkpoints and finals arrive here (each pinned to --reply their brief id).`,
    `2. Keep the board alive — poll in a loop, cheaply: crewbus listen --from ${me} --timeout 120000 (blocks until a DM arrives; re-issue after each wake; fall back to sleep 60 + inbox --digest when listen is unavailable). Triage as DMs land: unblock, dedupe sibling lanes, point a worker at its sibling's finding instead of redoing it.`,
    ...(managed
      ? [`3. Watch crew health: the deterministic supervisor owns process liveness and automatic respawns for managed lanes — you must NOT race it with manual crewbus respawn calls for managed lanes. Inspect health with crewbus supervisor status (and --json) and focus on approvals, triage, verification, and reporting. Managed crew id(s): ${managedIds.length ? managedIds.join(", ") : "(see crewbus supervisor status)"}. Provider pauses are supervisor-owned: inspect crewbus supervisor status / crewbus supervisor limits, do NOT spawn or respawn lanes against a paused quota scope, and do NOT try to bypass or wait out reset/fallback times manually. A lane in quota_blocked is waiting for a provider reset, not dead; live lanes on other provider scopes continue normally.`]
      : [`3. Watch crew health: crewbus spawn-status --all. A worker that exited without a final is a lane to close: prefer the catch-up path first (crewbus respawn --from ${me} --to <name>${ws.some((w) => w.harness === "opencode") ? " (--fresh when its session id was never captured)" : ""}${auto ? " --auto (this crew was spawned fully-unattended; respawns inherit it)" : ""}); fall back to a fresh spawn (crewbus spawn --to <name> --persistent ... same mission text) only when respawn data is gone. Cap: 2 respawn attempts per lane before recording the stall on the board.`]),
    `4. Approvals: a worker's "approval:" ask (destructive/irreversible/out-of-scope) waits on your verdict — answer by --reply on its thread within the ask's stated timeout (crewbus send --from ${me} --to <worker> --reply <id> --body "approved ..." | "denied: <reason>; try-instead ..."). Silence beyond the ask's timeout reads as deny, fail-closed. Secrets/exfiltration/isolation-escape asks are NEVER approvable — deny and record it on the board.`,
    `5. Scope disputes or mission changes: record the open question on the board (artifact/lesson) and keep working conservatively; surface it in your aggregate. Same lane for milestones: batch started, lane closed, blocked, final aggregate.`,
    `6. Long promises get deadlines: when you push a task or a lane's window, stamp --needs-by <duration> on the DM; chase inbox rows marked [OVERDUE] explicitly; when a lane stalls, record it on the board rather than silently absorbing it.`,
    `7. Verify before relaying: worker claims about files/output get spot-checked against the board and ${cwd} when reasonable; do not relay a claim you contradict. Record what you verified in the thread.`,
    ``,
    `Never: change the workers' mission text (the mission above is the user's brief — pass it through verbatim), redo workers' work yourself, paste secrets (reference file paths), or micro-manage strategy. Peer-coordination belongs to the peers; your lane is keeping the crew healthy, helping resolve verdicts/approvals, and watching the clock.`,
    ...(managed
      ? [`Exit: when every lane has a final report or a deliberate stand-down, post the aggregate on the board (artifact publish and/or lesson post — include outcome, lanes closed, respawn count, artifacts left). Then for EACH finished active crew run: crewbus supervisor complete --from worker-auto --crew <id> --summary "<one-line outcome>"${managedIds.length ? ` (current id(s): ${managedIds.join(", ")})` : ""}. Only after every crew you own is marked complete may you exit; exiting while active crews remain unmarked is treated as a crash and the supervisor will restart you. If the board is stalled with nothing spawnable, post the aggregate with the stall reason, mark the affected crew complete with that reason, and exit.`]
      : [`Exit: when every lane has a final report or a deliberate stand-down, post the aggregate on the board (artifact publish and/or lesson post — include outcome, lanes closed, respawn count, artifacts left), then you may exit. If the board is stalled with nothing spawnable, post the aggregate with the stall reason and exit.`]),
    ``,
    `Protocol:`,
    `3. Poll cheap and often: crewbus inbox --from ${me} --unacked --digest (full read only on hits). A full inbox dump every step will eat your context window.`,
    `4. Never post secrets — reference their location instead. Today is ${today}.`,
  ].join("\n");
}


// Ensure the board worker-auto exists, boot it as a detached persistent
// coordinator when it is not already live, then transfer crew ownership
// (workers' spawnedBy -> workerAuto). A live worker-auto is reused, never
// duplicated: briefs land in the same lane by name.
// opts: { d, spawnOpts, subject, body, rev, logDir, workers, batch,
//         crew, workbench, auto, budgetTokens, budgetMinutes }
// Returns { action: "created"|"reused"|"skipped", reason?, workerAutoName,
//           pid?, logPath?, promptPath?, token?, transferred?, stoodDown? }.
// `token` is returned only when the identity was minted by this call.
export function provisionWorkerAuto(d, opts) {
  const workerAutoName = WORKER_AUTO_NAME;
  const o = opts || {};
  const ident = ensureWorkerAuto(d);
  if (!ident) {
    return { action: "skipped", reason: "could not mint the board worker-auto", workerAutoName };
  }
  const token = ident.created ? ident.token : undefined;
  const rec = readAgent(d, workerAutoName);
  // Standing = pid alive AND not stale (reboot + OS pid reuse: an unrelated
  // process recycled the pid — see isPidStale; stale disqualifies reuse).
  const standing = rec && typeof rec.spawnedPid === "number" && pidAlive(rec.spawnedPid) && !isPidStale(rec.spawnedPid, rec.spawnedAt);
  const coordToken = loadTokenFile(d.root, workerAutoName) || ident.token;
  if (!standing && !coordToken) {
    return { action: "skipped", reason: `worker-auto lane has no live coordinator and no token file`, workerAutoName };
  }
  let booted = null;
  if (!standing) {
    try {
      const managedIds = Array.from(new Set([].concat(o.crewId ? [o.crewId] : [], Array.isArray(o.crewIds) ? o.crewIds : []).filter(Boolean)));
      const managed = o.managed === true || managedIds.length > 0;
      const launchMeta = o.launchMeta || (managed ? {
        managed: true,
        crewId: managedIds[0],
        runId: o.runId,
        quotaScope: o.quotaScope,
      } : undefined);
      booted = bootWorker(d, o.spawnOpts, {
        to: workerAutoName, id: o.batch || "worker-auto", from: workerAutoName, workerAuto: workerAutoName, subject: o.subject,
        body: o.body, rev: o.rev, logDir: o.logDir, crew: o.crew,
        workbench: o.workbench, prompt: buildWorkerAutoPrompt({
          name: workerAutoName, subject: o.subject, body: o.body,
          batch: o.batch, workers: o.workers, crew: o.crew,
          cwd: (o.spawnOpts && o.spawnOpts.cwd) || process.cwd(),
          root: d.root, auto: !!o.auto, workbench: o.workbench,
          budgetTokens: o.budgetTokens, budgetMinutes: o.budgetMinutes,
          managed, crewId: managedIds[0], crewIds: managedIds,
        }),
        spawnedLifetime: "persistent",
        budgetTokens: o.budgetTokens, budgetMinutes: o.budgetMinutes, deadlineAt: undefined,
        launchMeta,
      });
    } catch (e) {
      const detail = String((e && (e.message || e)) || e).slice(0, 160);
      if (ident.created) {
        try { touchAgent(d, workerAutoName, { lastDir: (o.spawnOpts && o.spawnOpts.cwd) || undefined }); } catch {}
        return { action: "created", reason: `worker-auto boot failed (${detail}) — lane minted; token at logs/${workerAutoName}.token`, workerAutoName, token };
      }
      return { action: "skipped", reason: `worker-auto boot failed (${detail})`, workerAutoName };
    }
  }
  try { touchAgent(d, workerAutoName, { lastDir: (o.spawnOpts && o.spawnOpts.cwd) || undefined }); } catch {}
  // Crew ownership: workers belong to the worker-auto (audit keeps the
  // original actor in the chain record).
  let transferred = 0;
  for (const w of (Array.isArray(o.workers) ? o.workers : [])) {
    if (!w || !w.name) continue;
    try { touchAgent(d, w.name, { spawnedBy: workerAutoName }); transferred += 1; } catch {}
  }
  return {
    action: standing ? "reused" : (booted ? "created" : "skipped"),
    workerAutoName,
    pid: booted ? booted.pid : (rec && rec.spawnedPid),
    logPath: booted ? booted.logPath : undefined,
    promptPath: booted ? booted.promptPath : undefined,
    token,
    transferred,
    stoodDown: !!standing,
  };
}

// Resolve the real opencode binary from PATH, once per process. npm installs
// expose cmd/bash/ps1 shims that shell out to the real exe; running through
// them (the old `shell: true` path) drags the Bun binary into cmd.exe, which
// block-buffers stdout in console-less detached contexts — a hard kill then
// drops the buffer and the worker log never reveals the session id. Each shim
// embeds its target path (cmd: "%dp0%\node_modules\...\opencode.exe", shims:
// "$basedir/node_modules/...\opencode.exe"), so extract it, verify the file
// exists, and memoize. Returns the exe path, or null when resolution fails —
// callers fall back to the shim invocation they always used.
let _opencodeExe = undefined; // undefined = unresolved; string | null after
export function resolveOpencodeExe() {
  if (process.env.OPENCODE_EXE !== undefined) return process.env.OPENCODE_EXE || null;
  if (_opencodeExe !== undefined) return _opencodeExe;
  _opencodeExe = null;
  try {
    const probe = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(probe, ["opencode"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
    for (const raw of String(out || "").split(/\r?\n/)) {
      const shim = raw.trim();
      if (!shim) continue;
      let target = shim;
      if (process.platform === "win32" && !/\.exe$/i.test(shim)) {
        try {
          const m = /"([^"\n]*?\.exe)"/i.exec(fs.readFileSync(shim, "utf8"));
          if (m) target = m[1].replace(/%~?dp0%/gi, path.dirname(shim)).replace(/\$basedir/gi, path.dirname(shim));
        } catch {}
      }
      target = path.resolve(target);
      try {
        if (fs.existsSync(target) && fs.statSync(target).isFile() && (process.platform === "win32" ? /\.exe$/i.test(target) : true)) {
          _opencodeExe = target;
          break;
        }
      } catch {}
    }
  } catch {}
  return _opencodeExe;
}

// opencode v2 removed `run --dir` (the child process cwd is authoritative);
// v1 still accepts `--dir <cwd>`. Detect the major version once per binary
// with a short timeout so a shim/unresponsive binary never stalls spawn;
// unresolved or unknown versions keep the v1 flag (safe default).
const _opencodeMajorCache = new Map();
export function parseOpencodeMajorVersion(out) {
  const s = String(out || "");
  const named = s.match(/\bopencode(?:\s+v)?[\s/]*(\d+)\.\d+(?:\.\d+)?/i);
  if (named) return Number(named[1]);
  const generic = s.match(/\bv?(\d+)\.\d+\.\d+\b/i);
  return generic ? Number(generic[1]) : null;
}
export function resolveOpencodeMajorVersion(exe) {
  const bin = exe === undefined ? resolveOpencodeExe() : exe;
  if (!bin) return null;
  if (_opencodeMajorCache.has(bin)) return _opencodeMajorCache.get(bin);
  let out = "";
  try {
    out = execFileSync(bin, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      windowsHide: true,
    });
  } catch (e) {
    out = String((e && (e.stdout || e.stderr)) || "");
  }
  const major = parseOpencodeMajorVersion(out);
  _opencodeMajorCache.set(bin, major);
  return major;
}

const _harnessExeCache = {};
export function resolveHarnessExe(harness) {
  const envKey = `${harness.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_EXE`;
  if (process.env[envKey] !== undefined) return process.env[envKey] || null;
  if (harness === "opencode") return resolveOpencodeExe();
  if (_harnessExeCache[harness] !== undefined) return _harnessExeCache[harness];
  _harnessExeCache[harness] = null;
  const binName = harness === "antigravity" ? "agy" : harness === "deepseek" ? "dsh" : harness;
  try {
    const probe = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(probe, [binName], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
    for (const raw of String(out || "").split(/\r?\n/)) {
      const shim = raw.trim();
      if (!shim) continue;
      if (process.platform === "win32") {
        if (/\.exe$/i.test(shim)) {
          _harnessExeCache[harness] = shim;
          break;
        }
        let txt = "";
        try { txt = fs.readFileSync(shim, "utf8"); } catch { continue; }
        const m = /"([^"\n]*?\.exe)"/i.exec(txt);
        if (m) {
          const target = path.resolve(m[1].replace(/%~?dp0%/gi, path.dirname(shim)).replace(/%dp0%/gi, path.dirname(shim)));
          if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            _harnessExeCache[harness] = target;
            break;
          }
        }
        const mJs = /"([^"\n]*?\.js)"/i.exec(txt);
        if (mJs) {
          const jsPath = path.resolve(mJs[1].replace(/%~?dp0%/gi, path.dirname(shim)).replace(/%dp0%/gi, path.dirname(shim)));
          const pkgDir = path.dirname(path.dirname(jsPath));
          for (const cand of [
            path.join(pkgDir, "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
            path.join(path.dirname(pkgDir), "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
          ]) {
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              _harnessExeCache[harness] = cand;
              break;
            }
          }
          if (_harnessExeCache[harness]) break;
        }
      } else {
        _harnessExeCache[harness] = shim;
        break;
      }
    }
  } catch {}
  return _harnessExeCache[harness];
}

// Per-worker model lists: `--model a,b,c` applies a/b/c to workers in order
// and cycles when there are more workers than models (same semantics as
// `--harness`). A single value keeps the old apply-to-all behavior. Commas
// inside bracketed harness params (cursor: model[context=1m,effort=high])
// are part of the model id, not list separators. Model IDs themselves do not
// contain top-level commas, so a top-level comma is the list separator.
export const MODEL_NAME_MAX = 100;
export const REASONING_NAME_MAX = 100;

function splitListTopLevel(raw) {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  const s = String(raw);
  const out = [];
  let buf = "";
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "[") depth++;
    else if (ch === "]" && depth > 0) depth--;
    if (ch === "," && depth === 0) {
      out.push(buf);
      buf = "";
    } else {
      buf += ch;
    }
  }
  out.push(buf);
  return out;
}

export function parseModelList(raw) {
  return splitListTopLevel(raw)
    .map((m) => (m === undefined || m === null ? "" : String(m).trim()))
    .filter(Boolean);
}

export function parseReasoningList(raw) {
  return splitListTopLevel(raw)
    .map((m) => (m === undefined || m === null ? "" : String(m).trim()))
    .filter(Boolean);
}

export function modelForIndex(models, i) {
  if (!Array.isArray(models) || models.length === 0) return undefined;
  const n = models.length;
  return models[((i % n) + n) % n];
}

export function reasoningForIndex(reasonings, i) {
  if (!Array.isArray(reasonings) || reasonings.length === 0) return undefined;
  const n = reasonings.length;
  return reasonings[((i % n) + n) % n];
}

export function modelListErrors(models) {
  const errors = [];
  for (const m of Array.isArray(models) ? models : []) {
    if (String(m).length > MODEL_NAME_MAX) errors.push(`model name too long (max ${MODEL_NAME_MAX} chars)`);
  }
  return errors;
}

export function reasoningListErrors(reasonings) {
  const errors = [];
  for (const r of Array.isArray(reasonings) ? reasonings : []) {
    if (String(r).length > REASONING_NAME_MAX) errors.push(`reasoning level too long (max ${REASONING_NAME_MAX} chars)`);
  }
  return errors;
}

// Harness mechanisms that cannot take reasoning on their own. Cursor puts
// effort inside the model's bracketed params; opencode v2 appends #variant to
// the model (v1 has a standalone --variant, so unknown/v1 passes here).
export function reasoningTargetError(harness, reasoning, model) {
  if (!reasoning) return null;
  if (harness === "cursor" && !model) {
    return "cursor reasoning requires a model (cursor has no standalone effort flag; effort is set as model[effort=<level>])";
  }
  if (harness === "opencode" && !model) {
    const major = resolveOpencodeMajorVersion();
    if (major !== null && major >= 2) {
      return "opencode v2 reasoning requires a model (v2 sets reasoning as model#variant; v1 uses --variant)";
    }
  }
  return null;
}

function gitCommonDirPath(cwd) {
  if (!cwd) return null;
  try {
    const raw = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
    }).trim();
    return raw ? path.resolve(raw) : null;
  } catch {
    try {
      const raw = execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
      }).trim();
      return raw ? path.resolve(cwd, raw) : null;
    } catch {
      return null;
    }
  }
}

function pathContains(parent, child) {
  const norm = (p) => {
    const r = path.resolve(p);
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const rel = path.relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function deepSeekProjectOverlayPath(cwd, root) {
  if (cwd) {
    const direct = path.join(cwd, ".dsh", "crewbus.overlay.yml");
    if (fs.existsSync(direct)) return direct;
    const common = gitCommonDirPath(cwd);
    if (common) {
      const main = path.join(path.dirname(common), ".dsh", "crewbus.overlay.yml");
      if (fs.existsSync(main)) return main;
    }
  }
  if (root) {
    const nearBoard = path.join(path.dirname(root), ".dsh", "crewbus.overlay.yml");
    if (fs.existsSync(nearBoard)) return nearBoard;
  }
  return null;
}

export function deepSeekModelOverlayPath(root, model, reasoning) {
  if (!root || (!model && !reasoning)) return null;
  // Model-only keeps the historical hash/path so existing overlays reuse
  // cleanly. Adding reasoning salts the hash so same-model/different-reasoning
  // workers never overwrite each other's patch.
  const key = reasoning ? (model ? `${model}\n${reasoning}` : `reasoning:${reasoning}`) : String(model);
  const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
  return path.join(root, "logs", "dsh-overlays", `model-${hash}.yml`);
}

export function writeDeepSeekModelOverlay(root, model, reasoning) {
  const file = deepSeekModelOverlayPath(root, model, reasoning);
  if (!file) return null;
  const modelId = model ? String(model) : "deepseek-flash";
  const content = `- id: agent-default-model\n  config:\n    provider: "deepseek-official"\n    model: ${JSON.stringify(modelId)}\n${reasoning ? `    reasoningEffort: ${JSON.stringify(String(reasoning))}\n` : ""}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let cur = null;
  try { cur = fs.readFileSync(file, "utf8"); } catch {}
  if (cur !== content) fs.writeFileSync(file, content);
  return file;
}

export function qwenSystemSettingsPath(env) {
  const e = env || process.env;
  const custom = e.QWEN_CODE_SYSTEM_SETTINGS_PATH;
  if (custom !== undefined && custom !== null && String(custom).trim() !== "") return String(custom);
  if (process.platform === "darwin") return "/Library/Application Support/QwenCode/settings.json";
  if (process.platform === "win32") return "C:\\ProgramData\\qwen-code\\settings.json";
  return "/etc/qwen-code/settings.json";
}

export function qwenSystemDefaultsPath(env) {
  const e = env || process.env;
  const custom = e.QWEN_CODE_SYSTEM_DEFAULTS_PATH;
  if (custom !== undefined && custom !== null && String(custom).trim() !== "") return String(custom);
  return path.join(path.dirname(qwenSystemSettingsPath(e)), "system-defaults.json");
}

export function qwenReasoningOverlayPath(root, reasoning) {
  if (!root || reasoning === undefined || reasoning === null || String(reasoning) === "") return null;
  const hash = crypto.createHash("sha256").update(String(reasoning)).digest("hex").slice(0, 16);
  return path.join(root, "logs", "qwen-overlays", `reasoning-${hash}.json`);
}

export function writeQwenReasoningOverlay(root, reasoning, baseEnv) {
  const file = qwenReasoningOverlayPath(root, reasoning);
  if (!file) return null;
  let doc = {};
  try {
    const basePath = qwenSystemSettingsPath(baseEnv || process.env);
    const parsed = JSON.parse(fs.readFileSync(basePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) doc = { ...parsed };
  } catch {}
  const prevModel = doc.model && typeof doc.model === "object" && !Array.isArray(doc.model) ? doc.model : {};
  doc.model = { ...prevModel, reasoningEffort: String(reasoning) };
  const content = JSON.stringify(doc, null, 2) + "\n";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let cur = null;
  try { cur = fs.readFileSync(file, "utf8"); } catch {}
  if (cur !== content) fs.writeFileSync(file, content);
  return file;
}

export function applyCursorReasoning(model, reasoning) {
  const s = String(model);
  const r = String(reasoning);
  const open = s.indexOf("[");
  const close = s.lastIndexOf("]");
  if (open !== -1 && close > open) {
    const head = s.slice(0, open);
    const tail = s.slice(close + 1);
    const parts = s.slice(open + 1, close).split(",").map((p) => p.trim()).filter(Boolean);
    const out = [];
    let replaced = false;
    for (const part of parts) {
      const eq = part.indexOf("=");
      const key = eq === -1 ? "" : part.slice(0, eq).trim().toLowerCase();
      if (key === "effort") {
        if (!replaced) {
          out.push(`effort=${r}`);
          replaced = true;
        }
      } else {
        out.push(part);
      }
    }
    if (!replaced) out.push(`effort=${r}`);
    return `${head}[${out.join(",")}]${tail}`;
  }
  return `${s}[effort=${r}]`;
}

function opencodeModelWithReasoning(model, reasoning) {
  const s = String(model);
  const hash = s.indexOf("#");
  return `${hash === -1 ? s : s.slice(0, hash)}#${String(reasoning)}`;
}

export function buildSpawnTarget({ harness, cmd, model, reasoning, auto, maxTurns, allowTools, cwd, root, name, promptPath, prompt, sessionId, provider, apiBase, apiKeyEnv, maxOutputTokens, freehandMode, contextWindow, legThreshold, noLegReset, verifyCmd, maxVerifyRetries }) { // line 4114
  const quoteFree = (s) => String(s).replace(/"/g, "'");
  if (harness === "freehand") {
    const freehandScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "freehand.js");
    const sessionDir = path.join(root || cwd || process.cwd(), "worker-sessions", String(name || "worker"), "freehand");
    const fargs = [freehandScript, "--session", sessionDir, "--cwd", cwd || process.cwd()];
    if (promptPath) fargs.push("--prompt-file", promptPath);
    if (provider) fargs.push("--provider", String(provider));
    if (model) fargs.push("--model", String(model));
    if (apiBase) fargs.push("--api-base", String(apiBase));
    if (apiKeyEnv) fargs.push("--api-key-env", String(apiKeyEnv));
    if (maxOutputTokens !== undefined) fargs.push("--max-output-tokens", String(maxOutputTokens));
    if (maxTurns !== undefined) fargs.push("--max-turns", String(maxTurns));
    if (freehandMode) fargs.push("--freehand-mode", String(freehandMode));
    if (contextWindow !== undefined) fargs.push("--context-window", String(contextWindow));
    if (legThreshold !== undefined) fargs.push("--leg-threshold", String(legThreshold));
    if (noLegReset) fargs.push("--no-leg-reset");
    if (verifyCmd) fargs.push("--verify-cmd", String(verifyCmd));
    if (maxVerifyRetries !== undefined) fargs.push("--max-verify-retries", String(maxVerifyRetries));
    return { exe: process.execPath, args: fargs, shell: false, env: { FREEHAND_SESSION: sessionDir } };
  }
  const comboErr = reasoningTargetError(harness, reasoning, model);
  if (comboErr) throw new Error(comboErr);
  if (harness === "opencode") {
    const shortMsg = `you are '${name}': read the attached brief and follow it`;
    const oargs = ["run", "--file", promptPath, "--title", `crewbus:${name}`];
    // opencode v2 removed `run --dir` (launchWorkerProcess passes cwd to
    // spawn); v1 still needs it. Unknown version keeps the v1 flag.
    const ocMajor = resolveOpencodeMajorVersion();
    if (ocMajor === null || ocMajor < 2) oargs.push("--dir", cwd);
    if (model) oargs.push("-m", ocMajor !== null && ocMajor >= 2 && reasoning ? opencodeModelWithReasoning(model, reasoning) : model);
    if (reasoning && (ocMajor === null || ocMajor < 2)) oargs.push("--variant", reasoning);
    if (auto) oargs.push("--auto");
    // --format json keeps the log machine-readable so the harness session id
    // can be captured from the event stream for later resume (see
    // extractHarnessSessionId / syncWorkerSession).
    oargs.push("--format", "json");
    oargs.push(shortMsg);
    // The resolved real exe runs with shell:false: output streams to the log
    // from byte one (no cmd.exe buffering) and the spawned pid IS the
    // harness process, so kill semantics stay honest too.
    const exe = resolveOpencodeExe();
    if (exe) return { exe, args: oargs, shell: false };
    return { exe: "opencode", args: oargs, shell: true };
  }
  if (harness === "claude") {
    // No positional prompt: `claude -p` reads the brief from stdin (docs).
    // --output-format json reports session_id for later resume (same as above).
    // --session-id pre-assigns it, so even a mid-run kill leaves a resumable
    // id on record (verified in CLI docs; needs a valid UUID).
    // Include mcp__crewbus__* in default allowedTools so bus tools can be invoked.
    const cargs = ["-p", "--output-format", "json", "--allowedTools", allowTools || "Read,Edit,Write,Bash,mcp__crewbus__*"];
    if (sessionId) cargs.push("--session-id", sessionId);
    if (model) cargs.push("--model", model);
    if (reasoning) cargs.push("--effort", reasoning);
    if (maxTurns !== undefined) cargs.push("--max-turns", String(maxTurns));
    if (auto) cargs.push("--dangerously-skip-permissions");
    return { exe: "claude", args: cargs, shell: true, stdinPath: promptPath };
  }
  if (harness === "codex") {
    // codex exec has no --file attach: the positional message points at the
    // brief file and the worker reads it with its own tools. Read-only is
    // the exec default, so workspace-write makes a worker that can work unattended;
    // -c approval_policy="never" avoids unexpected argument '-a' failure in codex exec;
    // --dangerously-bypass-hook-trust allows .codex/hooks.json to execute unattended;
    // --skip-git-repo-check allows non-repo cwds.
    // --json prints JSONL events: the first is thread.started {thread_id},
    // which shares the session-id namespace (session_id: ThreadId in core)
    // and is what `codex exec resume <id>` accepts — captured for respawn.
    const cargs = ["exec", "--json", "--sandbox", auto ? "danger-full-access" : "workspace-write", "-c", "approval_policy=\"never\"", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "-C", cwd];
    const mcpPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../crewbus-mcp.js");
    if (fs.existsSync(mcpPath)) {
      const normMcp = mcpPath.replace(/\\/g, "/");
      cargs.push("-c", 'mcp_servers.crewbus.command="node"', "-c", `mcp_servers.crewbus.args=["${normMcp}"]`);
    }
    if (model) cargs.push("--model", model);
    if (reasoning) cargs.push("--effort", reasoning);
    if (auto) cargs.push("--dangerously-bypass-approvals-and-sandbox");
    cargs.push(quoteFree(`you are '${name}': read the brief at ${promptPath} and follow it`));
    // Run the resolved real exe with shell:false: the -c values below carry
    // literal TOML double quotes (["<path>"], "never"), which a shell strips.
    // Fall back to the shim only when no exe can be resolved.
    const exe = resolveHarnessExe("codex");
    if (exe) return { exe, args: cargs, shell: false, stdinPath: promptPath };
    return { exe: "codex", args: cargs, shell: true, stdinPath: promptPath };
  }
  if (harness === "grok") {
    // grok.exe is a real binary: no shell, argv passes verbatim.
    // --output-format json emits sessionId for later resume (see above).
    // -s pre-assigns it (create-only UUID): the id is knowable at boot,
    // before the run emits anything — the mid-run-kill case.
    const gargs = ["--prompt-file", promptPath, "--cwd", cwd, "--output-format", "json", "--permission-mode", auto ? "bypassPermissions" : "auto", "--max-turns", String(maxTurns === undefined ? 50 : maxTurns)];
    if (sessionId) gargs.push("-s", sessionId);
    if (model) gargs.push("-m", model);
    if (reasoning) gargs.push("--reasoning-effort", reasoning);
    if (auto) gargs.push("--always-approve");
    return { exe: "grok", args: gargs, shell: false };
  }
  if (harness === "antigravity") {
    // agy.exe is a real binary (no shell, full prompt travels positionally —
    // Node quotes argv for CreateProcess itself). Headless via --print;
    // --mode accept-edits keeps file work unattended without the full
    // --dangerously-skip-permissions bypass (which --auto selects).
    const aargs = ["--print", prompt, "--mode", "accept-edits"];
    if (model) aargs.push("--model", model);
    if (reasoning) aargs.push("--effort", reasoning);
    if (auto) aargs.push("--dangerously-skip-permissions");
    return { exe: "agy", args: aargs, shell: false };
  }
  if (harness === "cursor") {
    // cursor-agent is the canonical binary (the `agent` alias is too generic
    // for PATH resolution, so shell:true resolves whichever exists).
    // --force is REQUIRED: without it print mode only proposes edits (silent
    // no-op for workers). --trust skips the first-run workspace prompt that
    // would stall a detached worker. The brief travels as a file the worker
    // reads with its own tools (like codex: no --file attach flag exists).
    const cargs = ["-p", "--force", "--trust", "--workspace", cwd];
    if (model) cargs.push("--model", reasoning ? applyCursorReasoning(model, reasoning) : model);
    if (auto) cargs.push("--yolo");
    cargs.push(quoteFree(`you are '${name}': read the brief at ${promptPath} and follow it`));
    return { exe: "cursor-agent", args: cargs, shell: true };
  }
  if (harness === "qwen") {
    // qwen is executed via CLI. Reasoning has no standalone flag: it lives in
    // the harness settings key model.reasoningEffort, injected via the
    // highest-precedence QWEN_CODE_SYSTEM_SETTINGS_PATH overlay written by
    // bootWorker; the target carries the env patch so dry-run never writes.
    const qargs = ["--output-format", "json"];
    if (sessionId) qargs.push("--session-id", sessionId);
    if (model) qargs.push("--model", model);
    if (maxTurns !== undefined) qargs.push("--max-session-turns", String(maxTurns));
    if (auto) qargs.push("-y", "--approval-mode", "yolo");
    if (allowTools) qargs.push("--allowed-tools", allowTools);
    qargs.push(quoteFree(`you are '${name}': read the brief at ${promptPath} and follow it`));
    let env;
    if (reasoning) {
      if (!root) throw new Error("qwen reasoning selection requires a board root");
      env = {
        QWEN_CODE_SYSTEM_SETTINGS_PATH: qwenReasoningOverlayPath(root, reasoning),
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: qwenSystemDefaultsPath(process.env),
      };
    }
    return { exe: "qwen", args: qargs, shell: true, stdinPath: promptPath, ...(env ? { env } : {}) };
  }
  if (harness === "deepseek") {
    if ((model || reasoning) && !root) throw new Error("deepseek model/reasoning selection requires a board root");
    const dargs = ["--profile", "headless"];
    const projectOverlay = deepSeekProjectOverlayPath(cwd, root);
    if (projectOverlay) dargs.push("--patch", projectOverlay);
    if (model || reasoning) dargs.push("--patch", deepSeekModelOverlayPath(root, model, reasoning));
    dargs.push("--json", "--permission-mode", auto ? "danger-full-access" : "workspace-write", "--approval-policy", auto ? "never" : "ask");
    const common = gitCommonDirPath(cwd);
    if (common && cwd && !pathContains(cwd, common)) dargs.push("--add-dir", common);
    const exe = resolveHarnessExe("deepseek");
    if (exe) return { exe, args: dargs, shell: false, stdinPath: promptPath };
    return { exe: "dsh", args: dargs, shell: true, stdinPath: promptPath };
  }
  fail(`unknown --harness "${harness}" (want opencode|claude|codex|grok|antigravity|cursor|qwen|deepseek)`);
}

// Resume targets for `respawn` (slice 2): same worker name, same conversation,
// new process. Flags verified per harness (see docs/COMPATIBILITY.md):
// opencode `run --session`, claude `-p --resume` (never --session-id: it
// cannot combine with --resume), codex `exec <parent opts> resume <id>`
// (parent options precede the subcommand), grok `-r`, agy `--conversation`,
// cursor `--resume`, deepseek `--session-id`. File/stdin plumbing mirrors buildSpawnTarget.
export function buildRespawnTarget({ harness, cmd, model, reasoning, auto, maxTurns, allowTools, cwd, root, name, promptPath, prompt, sessionId, provider, apiBase, apiKeyEnv, maxOutputTokens }) { // respawn slice 2
  if (harness === "freehand") {
    const base = buildSpawnTarget({ harness, cmd, model, reasoning, auto, maxTurns, allowTools, cwd, root, name, promptPath, prompt, provider, apiBase, apiKeyEnv, maxOutputTokens });
    return sessionId ? { ...base, args: [...base.args, "--resume"] } : base;
  }
  // No captured session id (the respawn --fresh fallback when a
  // harness id could not be captured): plain fresh boot of the catch-up
  // brief — the same command shape as spawn.
  if (!sessionId) {
    return buildSpawnTarget({ harness, cmd, model, reasoning, auto, maxTurns, allowTools, cwd, root, name, promptPath, prompt });
  }
  if (harness === "codex") {
    const base = buildSpawnTarget({ harness, cmd, model, reasoning, auto, maxTurns, allowTools, cwd, root, name, promptPath, prompt });
    // Point at the catch-up file (which links the original brief), not the
    // original brief — otherwise the worker never sees the restart context.
    const positional = String(`you are '${name}': read the catch-up brief at ${promptPath} and follow it`).replace(/"/g, "'");
    return { ...base, args: [...base.args.slice(0, -1), "resume", sessionId, positional] };
  }
  const t = buildSpawnTarget({ harness, cmd, model, reasoning, auto, maxTurns, allowTools, cwd, root, name, promptPath, prompt });
  const flag = harness === "opencode" ? ["--session", sessionId]
    : harness === "claude" ? ["--resume", sessionId]
    : harness === "grok" ? ["-r", sessionId]
    : harness === "antigravity" ? ["--conversation", sessionId]
    : harness === "cursor" ? ["--resume", sessionId]
    : harness === "qwen" ? ["--resume", sessionId]
    : harness === "deepseek" ? ["--session-id", sessionId]
    : null;
  if (!flag) fail(`unknown --harness "${harness}" (want opencode|claude|codex|grok|antigravity|cursor|qwen|deepseek|freehand)`);
  return { ...t, args: [...t.args, ...flag] };
}

export function buildRespawnBrief({ name, attempt, origPromptPath, briefId, harnessSessionId, harness, workerAuto, extraBody }) { // respawn slice 2
  // --fresh respawn (opencode with no captured id) boots fresh;
  // the wording must not claim "prior context intact" when there is none.
  const resumed = !harnessSessionId && harness === "opencode"
    ? "fresh session (opencode session id could not be captured; brief + checkpoints are your memory)"
    : `resumed ${harness} session ${harnessSessionId} (prior context intact)`;
  const lines = [
    `You are '${name}': this is restart attempt ${attempt} (${resumed}). Your previous process died.`,
    ``,
    `Your original brief is saved at ${origPromptPath} — re-read it first.`,
    `Then read your inbox: crewbus inbox --from ${name} (catch up on anything sent while you were down).`,
    `Then read your checkpoints: crewbus thread --id ${briefId} (latest checkpoint is your resume point — do not redo its "done" steps).`,
    `Continue the brief; do not redo completed steps — check files/worktree state first.`,
    `When done or blocked, DM a summary back: crewbus send --from ${name} --to ${workerAuto} --reply ${briefId} --body "..." (same thread as the original brief).`,
    `Same approval protocol as your original brief: send --priority high --subject "approval: ..." then listen --timeout 300000 (300s, silence = deny, fail-closed).`,
  ];
  if (extraBody && String(extraBody).trim()) lines.push("", "Additional instructions from the workerAuto:", String(extraBody).trim());
  return lines.join("\n");
}

export function formatSpawnCmd(t) { // line 4175
  const q = (a) => {
    const s = String(a);
    const shown = s.length > 120 ? s.slice(0, 120) + `...<${s.length} chars>` : s;
    return /[\s"]/.test(shown) ? `"${shown.replace(/"/g, '\\"')}"` : shown;
  };
  const envPrefix = t.env
    ? Object.entries(t.env).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${q(v)}`).join(" ") + " "
    : "";
  return `${envPrefix}${t.exe}${t.args.length ? " " + t.args.map(q).join(" ") : ""}${t.stdinPath ? " < brief-file" : ""}`;
}

// Harness session-id capture (respawn prerequisite).
// Spawned workers are detached: the parent learns the pid at boot, but the
// harness session id only appears in the worker's own log output. The five
// JSON-output harnesses (opencode --format json, claude --output-format
// json, grok --output-format json, codex exec --json, qwen --output-format
// json) all report it under a
// session-ish key; cursor/agy print no stable id on stdout, so capture stays
// null there until their CLIs grow one (see docs/COMPATIBILITY.md).
// `harness` selects nothing yet — reserved for per-harness shapes in the
// respawn step.
const SESSION_ID_KEYS = new Set([
  "session_id", "sessionid", "conversation_id", "conversationid",
  "thread_id", "threadid",
]);

function cleanSessionId(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().slice(0, 200);
  return s === "" ? null : s;
}

// Harness driver allowlist (mirrors packages/contracts/harness.json drivers;
// unknown values are omitted, never invented).
export const KNOWN_HARNESS_DRIVERS = ["opencode", "claude", "codex", "grok", "antigravity", "cursor", "qwen", "deepseek", "freehand"];

export function cleanHarnessDriver(raw) {
  const s = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase();
  if (!s) return undefined;
  const norm = s === "agy" ? "antigravity" : s;
  return KNOWN_HARNESS_DRIVERS.includes(norm) ? norm : undefined;
}

function scanSessionIds(node, depth, out) {
  if (!node || typeof node !== "object" || depth > 4 || out.length > 0) return;
  if (Array.isArray(node)) {
    for (const el of node) scanSessionIds(el, depth + 1, out);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    const kl = String(k).toLowerCase();
    if (SESSION_ID_KEYS.has(kl)) {
      const s = cleanSessionId(v);
      if (s) {
        out.push(s);
        return;
      }
    } else if ((kl === "session" || kl === "conversation") && v && typeof v === "object" && !Array.isArray(v)) {
      const s = cleanSessionId(v.id);
      if (s) {
        out.push(s);
        return;
      }
      scanSessionIds(v, depth + 1, out);
    } else if (v && typeof v === "object") {
      scanSessionIds(v, depth + 1, out);
    }
    if (out.length > 0) return;
  }
}

export function extractHarnessSessionId(harness, text) { // respawn slice 1
  if (text === undefined || text === null) return null;
  const src = String(text);
  // Single-object outputs first (grok prints one JSON object at the end,
  // possibly pretty-printed across lines), then JSON-lines streaming
  // (opencode events, claude stream-json style lines).
  try {
    const whole = JSON.parse(src);
    if (whole && typeof whole === "object") {
      const out = [];
      scanSessionIds(whole, 0, out);
      if (out.length > 0) return out[0];
    }
  } catch {}
  for (const line of src.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let obj = null;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    const out = [];
    scanSessionIds(obj, 0, out);
    if (out.length > 0) return out[0];
  }
  return null;
}

// ----------------------------------------------------------- opencode storage fallback
// opencode.exe (a Bun binary) buffers ALL stdout when run through the cmd.exe
// wrapper in a console-less detached context; a hard kill drops the buffer, so
// the worker log can stay empty and the log-scan capture above never fires.
// opencode 1.19+ independently persists every session to its SQLite database
// (WAL) the moment a run starts — on every platform at
// `%USERPROFILE%\.local\share\opencode\opencode.db` — with the exact spawn
// marker `--title crewbus:<name>` (buildSpawnTarget) and the worker cwd in
// `directory` (forward slashes). v1 stores sessions in the `session` table;
// v2 migrated it to `session_v2` (same id/title/directory/time_created
// columns). node:sqlite ships with Node >= 22 (repo floor is 18): every
// failure below degrades SILENTLY to log-scan-only.
let _sqliteModule = undefined; // undefined = not probed; object or null after
function opencodeSqliteModule() {
  if (_sqliteModule !== undefined) return _sqliteModule;
  _sqliteModule = null;
  // Dynamic import caches the module when its promise settles; the sync
  // require keeps the first (possibly pre-microtask) probe working. Missing
  // builtin (Node < 22) rejects — caught, cached as unavailable.
  import("node:sqlite").then(
    (m) => { _sqliteModule = m && typeof m.DatabaseSync === "function" ? m : null; },
    () => {}
  );
  try {
    const req = createRequire(import.meta.url);
    const m = req("node:sqlite");
    if (m && typeof m.DatabaseSync === "function") _sqliteModule = m;
  } catch {}
  return _sqliteModule;
}

// opencode normalizes paths to forward slashes and (verified) stores
// 'C:/Users/...'; compare lowercased on every platform. Both sides derive
// from the same spawn cwd wearing two spellings (Windows drive/segment
// casing disagrees freely; opencode's own normalization may recase
// elsewhere) — the matcher is about spellings, not filesystem identity.
function normalizeWorkspaceDir(dir) {
  return String(dir || "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

// Session tables in both opencode lines: v1 `session`, v2 `session_v2`
// (migration renames the table in place). Only accept tables with the four
// columns the capture query needs, so schema drift still reports honestly.
const OPENCODE_SESSION_TABLES = ["session", "session_v2"];
function opencodeSessionTables(db) {
  const out = [];
  for (const table of OPENCODE_SESSION_TABLES) {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c && c.name);
      if (["id", "title", "directory", "time_created"].every((c) => cols.includes(c))) out.push(table);
    } catch {}
  }
  return out;
}

// Best-effort opencode.db probe: { name, cwd, spawnedAt, dbPath? } -> id|null.
// Read-only (the WAL DB is opened readOnly whenever the Node build supports
// it); every failure returns null so the caller just stays log-scan-only. The
// 5-minute lookback from the spawn time guards title reuse across runs;
// ordering picks the newest row inside the window.
export function probeOpencodeStorage({ name, cwd, spawnedAt, dbPath } = {}) {
  try {
    const clean = String(name || "").trim();
    if (!clean || !cwd) return null;
    const birth = spawnedAt ? Date.parse(spawnedAt) : NaN;
    if (Number.isNaN(birth)) return null; // no window -> refuse to guess
    const mod = opencodeSqliteModule();
    if (!mod || typeof mod.DatabaseSync !== "function") return null;
    const dbFile = String(dbPath || process.env.OPENCODE_DB_PATH || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db"));
    if (!fs.existsSync(dbFile)) return null;
    let db = null;
    try {
      db = new mod.DatabaseSync(dbFile, { readOnly: true });
    } catch {
      db = null;
    }
    if (!db) {
      try { db = new mod.DatabaseSync(dbFile); } catch { return null; }
    }
    // Directory is filtered in JS, not SQL: sqlite `=` is case-sensitive and
    // the row spelling may disagree in case with the recorded cwd.
    const tables = opencodeSessionTables(db);
    if (tables.length === 0) {
      // schema drift (doctor guards this with PRAGMA table_info(session*))
      try { db.close(); } catch {}
      return null;
    }
    const rows = [];
    for (const table of tables) {
      try {
        for (const row of db.prepare(`SELECT id, time_created, directory FROM ${table} WHERE title = ? ORDER BY time_created DESC`).all(`crewbus:${clean}`)) {
          rows.push(row);
        }
      } catch {}
    }
    try { db.close(); } catch {}
    const want = normalizeWorkspaceDir(cwd);
    const floor = birth - 5 * 60 * 1000;
    let best = null;
    let bestAt = -Infinity;
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !row.id.trim()) continue;
      if (normalizeWorkspaceDir(row.directory) !== want) continue;
      const t = typeof row.time_created === "bigint" ? Number(row.time_created) : row.time_created;
      const at = typeof t === "number" ? (t > 1e12 ? t : t * 1000) : Date.parse(String(t));
      if (Number.isNaN(at) || at < floor || at <= bestAt) continue;
      bestAt = at;
      best = row.id.trim().slice(0, 200);
    }
    if (best) return best;
  } catch {}
  return null;
}

// Doctor support: can the storage fallback read session rows at all?
// One of "ok" | "drift" | "no-db" | "no-sqlite" | "error". Never throws.
export function opencodeStorageStatus(dbPath) {
  const p = String(dbPath || process.env.OPENCODE_DB_PATH || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db"));
  const mod = opencodeSqliteModule();
  const sqliteAvailable = !!mod && typeof mod.DatabaseSync === "function";
  if (!fs.existsSync(p)) return { status: "no-db", dbPath: p, sqliteAvailable };
  if (!sqliteAvailable) return { status: "no-sqlite", dbPath: p, sqliteAvailable: false };
  try {
    const db = new mod.DatabaseSync(p, { readOnly: true });
    try {
      const tables = opencodeSessionTables(db);
      if (tables.length === 0) return { status: "drift", dbPath: p, sqliteAvailable: true };
      const table = tables.includes("session_v2") ? "session_v2" : tables[0];
      return { status: "ok", dbPath: p, sqliteAvailable: true, table };
    } finally {
      try { db.close(); } catch {}
    }
  } catch (e) {
    return { status: "error", dbPath: p, sqliteAvailable: true, detail: String((e && (e.message || e)) || "").slice(0, 120) };
  }
}

// Worker-session binding lives beside the agent doc (not inside it) so
// presence heartbeats — which rewrite agent docs field-by-field in five
// places — can never wipe a captured id. Machine-local like pids: never
// synced (SYNC_SUBS is an explicit allowlist).
export function workerSessionPath(d, name) { // respawn slice 1
  return path.join(d.root, "worker-sessions", `${name}.json`);
}

export function readWorkerSession(d, name) { // respawn slice 1
  try {
    const doc = readJson(workerSessionPath(d, name));
    if (doc && doc.name === name) return doc;
    return null;
  } catch {
    return null;
  }
}

function newestWorkerLog(d, name) {
  let files = [];
  try {
    files = fs.readdirSync(path.join(d.root, "logs"))
      .filter((f) => f.startsWith(`${name}-`) && f.endsWith(".log"))
      .sort();
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  return path.join(d.root, "logs", files[files.length - 1]);
}

const WORKER_SESSION_TAIL_BYTES = 65536;

function readLogTail(p, maxBytes) {
  let st = null;
  try {
    st = fs.statSync(p);
  } catch {
    return null;
  }
  const size = st.size;
  if (size <= 0) return null;
  let fd = null;
  try {
    fd = fs.openSync(p, "r");
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(Math.min(size - start, maxBytes));
    fs.readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString("utf8"), size, mtime: st.mtimeMs };
  } catch {
    return null;
  } finally {
    try {
      if (fd !== null) fs.closeSync(fd);
    } catch {}
  }
}

// Lazy capture: return the stored binding when the log hasn't grown; else
// scan the newest tail and reconcile with it. idSource tracks provenance:
// "preassigned" (minted at boot, not yet seen in the log),
// "preassigned-confirmed" (log corroborates the minted id),
// "log" (found in the log, nothing minted), "log-override" (log disagrees
// with the minted id — trust the log: the installed harness may have
// ignored the pre-assign flag), and "storage" (read from the harness's own
// on-disk store when the log reveals nothing — see probeOpencodeStorage).
// Workers that never emit an id cost one small stat per status call, never
// a scan. Never throws.
const STORAGE_PROBE_INTERVAL_MS = 30000;

export function syncWorkerSession(d, name, logPath, storageProbe) { // respawn slice 1
  const prev = readWorkerSession(d, name);
  const lp = logPath || (prev && prev.logPath) || newestWorkerLog(d, name);
  if (!lp) return prev;
  const tail = readLogTail(lp, WORKER_SESSION_TAIL_BYTES);
  if (!tail) return prev;
  // Storage fallback applies only for opencode with no id captured yet, and
  // at most every ~30s (storageCheckedAt guard). Log-scan keeps precedence:
  // a log-confirmed id always wins over a DB-read one, regardless of order.
  const storagePending = ((prev && prev.harness) === "opencode") && !(prev && prev.harnessSessionId);
  const lastStorageAt = prev && prev.storageCheckedAt ? Date.parse(prev.storageCheckedAt) : NaN;
  const storageDue = Number.isNaN(lastStorageAt) || Date.now() - lastStorageAt >= STORAGE_PROBE_INTERVAL_MS;
  if (prev && prev.logPath === lp && prev.checkedSize === tail.size && prev.checkedMtime === tail.mtime && !(storagePending && storageDue)) return prev;
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const extracted = extractHarnessSessionId(prev && prev.harness, tail.text);
  const prevId = prev && prev.harnessSessionId;
  let id = prevId || undefined;
  let source = (prev && prev.idSource) || undefined;
  let capturedAt = (prev && prev.capturedAt) || undefined;
  if (extracted && extracted !== prevId) {
    id = extracted;
    source = prevId ? "log-override" : "log";
    capturedAt = now;
  } else if (extracted && prevId && source === "preassigned") {
    source = "preassigned-confirmed";
  }
  let storageCheckedAt = (prev && prev.storageCheckedAt) || undefined;
  if (storagePending && storageDue && !id) { // log scan wins when both fire
    storageCheckedAt = now;
    const probe = storageProbe === undefined ? probeOpencodeStorage : storageProbe; // tests inject a fake
    let probed = null;
    try {
      probed = probe({ name, cwd: prev && prev.cwd, spawnedAt: prev && prev.spawnedAt });
    } catch {
      probed = null;
    }
    if (probed) {
      id = String(probed);
      source = "storage";
      capturedAt = now;
    }
  }
  const doc = {
    ...((prev && typeof prev === "object") ? prev : {}),
    name,
    harness: (prev && prev.harness) || undefined,
    spawnedPid: (prev && prev.spawnedPid) || undefined,
    spawnedAt: (prev && prev.spawnedAt) || undefined,
    briefId: (prev && prev.briefId) || undefined,
    logPath: lp,
    harnessSessionId: id,
    idSource: source,
    capturedAt,
    storageCheckedAt,
    checkedSize: tail.size,
    checkedMtime: tail.mtime,
    checkedAt: now,
  };
  // Drop undefined so a re-scan never resurrects cleared fields and the
  // doc stays a merge of the boot record (promptPath, model, cwd, cmd,
  // respawnCount, …) plus the latest capture — never an enumeration.
  for (const k of Object.keys(doc)) {
    if (doc[k] === undefined) delete doc[k];
  }
  try {
    fs.mkdirSync(path.join(d.root, "worker-sessions"), { recursive: true });
    writeJson(workerSessionPath(d, name), doc);
  } catch {}
  return doc;
}

// Detached launch shared by boot and respawn: prompt/log files are written
// by the caller; this opens fds, spawns detached, and cleans up. Returns
// { pid }. Throws on spawn failure (fds still closed).
export function launchWorkerProcess({ exe, args, shell, cwd, env, logPath, stdinPath }) { // respawn slice 2
  const logFd = fs.openSync(logPath, "a");
  let inFd = null;
    let child = null;
    try {
      // claude reads the brief from stdin; everyone else takes paths/args, so
      // the long prompt never travels through shell quoting. shell:true with
      // non-empty args is DEP0190 on modern Node — resolveShellShot keeps the
      // old cmd/sh wire format while spawning the shell as an explicit argv0.
      const stdio = ["ignore", logFd, logFd];
      if (stdinPath) {
        inFd = fs.openSync(stdinPath, "r");
        stdio[0] = inFd;
      }
      const direct = resolveHarnessExe(exe);
      let targetExe = exe;
      let targetShell = shell;
      if (direct) {
        targetExe = direct;
        targetShell = false;
      }
      const shot = resolveShellShot(targetExe, args || [], targetShell);
      child = spawn(shot.exe, shot.args, { cwd, env, detached: true, stdio, shell: shot.shell, windowsHide: true, ...shot.extraOptions });
    } catch (e) {
    try { fs.closeSync(logFd); } catch {}
    try { if (inFd !== null) fs.closeSync(inFd); } catch {}
    throw e;
  }
  try { fs.closeSync(logFd); } catch {}
  try { if (inFd !== null) fs.closeSync(inFd); } catch {}
  if (!child || !child.pid) throw new Error("launcher returned no pid");
  child.unref();
  return { pid: child.pid };
}

// Ensure board-local bin/ shim exists (crewbus.cmd on Windows, crewbus on POSIX)
// so any harness worker spawned by Desktop or CLI can find `crewbus` in PATH without global npm install.
export function ensureBoardCliShim(d) {
  if (!d || !d.root) return "";
  const binDir = path.join(d.root, "bin");
  try {
    fs.mkdirSync(binDir, { recursive: true });
    const nodeExe = process.execPath;
    const cliJs = path.resolve(process.argv[1]);

    const cmdPath = path.join(binDir, "crewbus.cmd");
    const cmdContent = `@echo off\r\n"${nodeExe}" "${cliJs}" %*\r\n`;
    try {
      if (!fs.existsSync(cmdPath) || fs.readFileSync(cmdPath, "utf8") !== cmdContent) {
        fs.writeFileSync(cmdPath, cmdContent, "utf8");
      }
    } catch {}

    const shPath = path.join(binDir, "crewbus");
    const shContent = `#!/bin/sh\nexec "${nodeExe.replace(/\\/g, "/")}" "${cliJs.replace(/\\/g, "/")}" "$@"\n`;
    try {
      if (!fs.existsSync(shPath) || fs.readFileSync(shPath, "utf8") !== shContent) {
        fs.writeFileSync(shPath, shContent, "utf8");
        try { fs.chmodSync(shPath, 0o755); } catch {}
      }
    } catch {}
  } catch {}
  return binDir;
}

// Install standalone CLI wrappers to user PATH (~/.crewbus/bin)
// Works offline using the bundled node engine and crewbus.js (no npm needed).
export function installCliToUserPath() {
  const nodeExe = process.execPath;
  const cliJs = path.resolve(process.argv[1]);
  const userBinDir = path.join(os.homedir(), ".crewbus", "bin");
  fs.mkdirSync(userBinDir, { recursive: true });

  const cmdPath = path.join(userBinDir, "crewbus.cmd");
  const cmdContent = `@echo off\r\n"${nodeExe}" "${cliJs}" %*\r\n`;
  fs.writeFileSync(cmdPath, cmdContent, "utf8");

  const shPath = path.join(userBinDir, "crewbus");
  const shContent = `#!/bin/sh\nexec "${nodeExe.replace(/\\/g, "/")}" "${cliJs.replace(/\\/g, "/")}" "$@"\n`;
  fs.writeFileSync(shPath, shContent, "utf8");
  try { fs.chmodSync(shPath, 0o755); } catch {}

  let addedToPath = false;
  let detail = "";

  if (process.platform === "win32") {
    try {
      const getCmd = "[Environment]::GetEnvironmentVariable('Path', 'User')";
      const current = execFileSync("powershell.exe", ["-NoProfile", "-Command", getCmd], { encoding: "utf8", timeout: 5000 }).trim();
      const parts = current.split(";").map((p) => p.trim()).filter(Boolean);
      const normalizedBin = path.resolve(userBinDir).toLowerCase();
      const alreadyThere = parts.some((p) => path.resolve(p).toLowerCase() === normalizedBin);
      if (!alreadyThere) {
        const newPath = parts.concat([userBinDir]).join(";");
        const setCmd = `[Environment]::SetEnvironmentVariable('Path', '${newPath.replace(/'/g, "''")}', 'User')`;
        execFileSync("powershell.exe", ["-NoProfile", "-Command", setCmd], { encoding: "utf8", timeout: 5000 });
        addedToPath = true;
        detail = "Added to Windows User PATH (effective in newly opened terminals)";
      } else {
        detail = "Already present in Windows User PATH";
      }
    } catch (e) {
      detail = `Wrote shims to ${userBinDir}, but could not update User PATH automatically: ${(e && e.message) || e}`;
    }
  } else {
    // POSIX: macOS / Linux
    const localBin = path.join(os.homedir(), ".local", "bin");
    let linked = false;
    try {
      if (fs.existsSync(localBin)) {
        const target = path.join(localBin, "crewbus");
        try { fs.unlinkSync(target); } catch {}
        fs.symlinkSync(shPath, target);
        linked = true;
        addedToPath = true;
        detail = `Symlinked to ${target}`;
      }
    } catch {}
    if (!linked) {
      const rcFile = path.join(os.homedir(), process.platform === "darwin" ? ".zshrc" : ".bashrc");
      const exportLine = `export PATH="$HOME/.crewbus/bin:$PATH"`;
      try {
        let content = "";
        try { content = fs.readFileSync(rcFile, "utf8"); } catch {}
        if (!content.includes(".crewbus/bin")) {
          fs.appendFileSync(rcFile, `\n# CrewBus CLI\n${exportLine}\n`, "utf8");
          addedToPath = true;
          detail = `Added export to ${rcFile}`;
        } else {
          detail = `Already configured in ${rcFile}`;
        }
      } catch (e) {
        detail = `Wrote shim to ${userBinDir}`;
      }
    }
  }

  return { ok: true, binDir: userBinDir, addedToPath, detail };
}

// Managed-launch metadata normalization (R0.4). Legacy callers pass no
// metadata and get the exact old record shapes; managed paths stamp crew,
// run, host, boot, and quota-scope markers without ever persisting env values.
function normalizeLaunchMeta(raw, spawnOpts) {
  const o = (raw && typeof raw === "object") ? raw : {};
  const str = (v, n) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : undefined);
  const crewId = str(o.crewId, 128);
  const runId = str(o.runId, 128);
  const quotaScope = str(o.quotaScope ?? (spawnOpts && spawnOpts.quotaScope), 64);
  const managed = o.managed === true || !!crewId || !!runId;
  if (!managed && !quotaScope) return null;
  return {
    managed,
    crewId,
    runId,
    quotaScope,
    hostId: str(o.hostId, 128) || (managed ? getHostId() : undefined),
    bootId: str(o.bootId, 256) || (managed ? (currentBootId() || undefined) : undefined),
    worktree: str(o.worktree ?? (spawnOpts && spawnOpts.worktree), 4096),
    branch: str(o.branch ?? (spawnOpts && spawnOpts.branch), 512),
    lifetime: str(o.lifetime ?? (spawnOpts && spawnOpts.lifetime), 32),
    attempt: Number.isInteger(o.attempt) && o.attempt > 0 ? o.attempt : undefined,
  };
}

function envNameList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(",").map((x) => x.trim()).filter(Boolean);
  return undefined;
}

function managedBootHeader(kind, { name, at, briefId, harness, promptPath, attempt, meta }) {
  const bits = [`# crewbus ${kind} ${name} at ${at} brief ${briefId || "worker-auto"} harness ${harness || "opencode"} prompt ${promptPath}`];
  if (attempt !== undefined) bits.push(`attempt ${attempt}`);
  if (meta && meta.runId) bits.push(`run ${meta.runId}`);
  if (meta && meta.crewId) bits.push(`crew ${meta.crewId}`);
  return bits.join(" ") + "\n";
}

function metaAgentFields(meta) {
  const out = {};
  if (!meta) return out;
  if (meta.crewId) out.crewId = meta.crewId;
  if (meta.runId) out.runId = meta.runId;
  if (meta.hostId) out.hostId = meta.hostId;
  if (meta.bootId) out.bootId = meta.bootId;
  return out;
}

function launchSnapshotSpec(spawnOpts, opts, meta) {
  const o = opts || {};
  const so = spawnOpts || {};
  const worktree = o.spawnedWorktree || so.worktree || (meta && meta.worktree) || undefined;
  const branch = o.spawnedBranch || so.branch || (meta && meta.branch) || undefined;
  const lifetime = o.spawnedLifetime || so.lifetime || (meta && meta.lifetime) || undefined;
  const budgetTokens = o.budgetTokens !== undefined ? o.budgetTokens : so.budgetTokens;
  const budgetMinutes = o.budgetMinutes !== undefined ? o.budgetMinutes : so.budgetMinutes;
  const deadlineAt = o.deadlineAt !== undefined ? o.deadlineAt : so.deadlineAt;
  const quotaScope = (meta && meta.quotaScope) || so.quotaScope || undefined;
  const allowEnv = envNameList(so.allowEnv);
  const spec = {
    harness: so.harness,
    model: so.model,
    reasoning: so.reasoning,
    auto: so.auto,
    maxTurns: so.maxTurns,
    allowTools: so.allowTools,
    cwd: so.cwd,
    worktree,
    branch,
    lifetime,
    budgetTokens,
    budgetMinutes,
    deadlineAt,
    freehandMode: so.freehandMode,
    contextWindow: so.contextWindow,
    legThreshold: so.legThreshold,
    noLegReset: so.noLegReset,
    verifyCmd: so.verifyCmd,
    maxVerifyRetries: so.maxVerifyRetries,
    keepEnv: !!so.keepEnv,
    allowEnv,
    quotaScope,
    provider: so.provider,
    apiBase: so.apiBase,
    apiKeyEnv: so.apiKeyEnv,
    maxOutputTokens: so.maxOutputTokens,
    cmd: so.cmd,
  };
  for (const k of Object.keys(spec)) if (spec[k] === undefined) delete spec[k];
  return { spec, worktree, branch, lifetime, budgetTokens, budgetMinutes, deadlineAt, allowEnv, quotaScope };
}

function snapshotExtraFields(spawnOpts, opts, meta) {
  const f = launchSnapshotSpec(spawnOpts, opts, meta);
  const out = {
    keepEnv: !!(spawnOpts && spawnOpts.keepEnv),
    allowEnv: f.allowEnv,
    worktree: f.worktree,
    branch: f.branch,
    lifetime: f.lifetime,
    budgetTokens: f.budgetTokens,
    budgetMinutes: f.budgetMinutes,
    deadlineAt: f.deadlineAt,
    quotaScope: f.quotaScope,
    launchSpec: f.spec,
    ...metaAgentFields(meta),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

export function bootWorker(d, spawnOpts, { to, id, from, workerAuto, subject, body, rev, logDir, budgetTokens, budgetMinutes, deadlineAt, spawnedWorktree, spawnedBranch, spawnedLifetime, sessionId, crew, workbench, prompt, launchMeta }) { // line 4338
  const { cwd, root } = spawnOpts;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  // Prompt override: the worker-auto passes its own prompt
  // (buildWorkerAutoPrompt); everything else uses the worker template.
  const finalPrompt = (typeof prompt === "string" && prompt.trim()) ? prompt : buildSpawnPrompt({ name: to, workerAuto, subject, body, replyId: id, rev, cwd, root, crew, workbench });
  const promptPath = path.join(logDir, `${to}-${stamp}.prompt.md`);
    fs.writeFileSync(promptPath, finalPrompt + "\n");
    const logPath = path.join(logDir, `${to}-${stamp}.log`);
    // Boot metadata first: child stdout is often block-buffered (or never
    // flushed at all on some harnesses), so the log must carry proof of
    // life from minute one even if the worker prints nothing for hours.
    const meta = normalizeLaunchMeta(launchMeta, spawnOpts);
    try {
      fs.writeFileSync(logPath, managedBootHeader("boot", { name: to, at: new Date().toISOString(), briefId: id, harness: spawnOpts.harness, promptPath, meta }));
    } catch {}
  const scrub = scrubChildEnv(process.env, spawnOpts);
  const childEnv = { ...scrub.env, CREWBUS_DIR: d.root, CREWBUS_AGENT: to };
  if (meta && meta.crewId) childEnv.CREWBUS_CREW_ID = meta.crewId;
  if (meta && meta.runId) childEnv.CREWBUS_RUN_ID = meta.runId;
  applyClaudePermissionEnv(childEnv, spawnOpts.harness, spawnOpts.auto);
  const shimDir = ensureBoardCliShim(d);
  if (shimDir) {
    const pKey = Object.keys(childEnv).find((k) => k.toUpperCase() === "PATH") || "PATH";
    const curPath = childEnv[pKey] || "";
    const newPath = curPath ? `${shimDir}${path.delimiter}${curPath}` : shimDir;
    childEnv[pKey] = newPath;
    if (process.platform === "win32") {
      childEnv.PATH = newPath;
      childEnv.Path = newPath;
    }
  }
  if (!scrub.kept && scrub.scrubbed.length > 0) {
    process.stderr.write(`crewbus: scrubbed ${scrub.scrubbed.length} credential var(s) from ${to}'s environment (${scrub.scrubbed.slice(0, 5).join(", ")}${scrub.scrubbed.length > 5 ? ", …" : ""}) — --keep-env to inherit, --allow-env to keep listed names\n`);
  }
  // Pre-assign the harness session id where the CLI supports creating with
  // one (claude --session-id, grok -s, qwen --session-id): the binding then holds a resumable
  // id from boot, even if the worker dies before emitting any output — the
  // mid-run-kill case log parsing can never cover. Explicit override wins
  // (tests); otherwise mint fresh. opencode/codex rely on log parsing
  // (early event stream / thread.started); cursor/agy offer neither.
  let preId = sessionId && String(sessionId).trim() ? String(sessionId).trim() : undefined;
  if (preId && spawnOpts.harness === "deepseek") preId = undefined;
  if (!preId && (spawnOpts.harness === "claude" || spawnOpts.harness === "grok" || spawnOpts.harness === "qwen")) {
    try {
      preId = crypto.randomUUID();
    } catch {
      preId = undefined;
    }
  }
  if (spawnOpts.harness === "deepseek" && (spawnOpts.model || spawnOpts.reasoning)) writeDeepSeekModelOverlay(root, spawnOpts.model, spawnOpts.reasoning);
  if (spawnOpts.harness === "qwen" && spawnOpts.reasoning) writeQwenReasoningOverlay(root, spawnOpts.reasoning);
  const target = buildSpawnTarget({ ...spawnOpts, name: to, promptPath, prompt: finalPrompt, sessionId: preId });
  if (target.env) Object.assign(childEnv, target.env);
  const { pid } = launchWorkerProcess({ exe: target.exe, args: target.args, shell: target.shell, cwd, env: childEnv, logPath, stdinPath: target.stdinPath });
  const snapExtra = snapshotExtraFields(spawnOpts, { budgetTokens, budgetMinutes, deadlineAt, spawnedWorktree, spawnedBranch, spawnedLifetime }, meta);
  touchAgent(d, to, {
    spawnedPid: pid, spawnedAt: new Date().toISOString(), spawnedBy: from, briefId: id, lastDir: cwd,
    budgetTokens, budgetMinutes,
    budgetSince: (budgetTokens !== undefined || budgetMinutes !== undefined) ? new Date().toISOString() : undefined,
    deadlineAt,
    spawnedWorktree: spawnedWorktree || snapExtra.worktree || undefined,
    spawnedBranch: spawnedBranch || snapExtra.branch || undefined,
    spawnedLifetime: spawnedLifetime || snapExtra.lifetime || undefined,
    spawnedHarness: cleanHarnessDriver(spawnOpts.harness),
    spawnedEnvScrubbed: scrub.kept ? 0 : scrub.scrubbed.length,
    ...metaAgentFields(meta),
  });
  // Binding doc for the later respawn step (preassigned id lands here
  // synchronously; otherwise the id fills in lazily via syncWorkerSession
  // as the worker's log grows). The spawn-opts snapshot lets respawn
  // reproduce the exact command. Best-effort: boot must never fail on
  // bookkeeping.
  try {
    fs.mkdirSync(path.join(d.root, "worker-sessions"), { recursive: true });
    writeJson(path.join(d.root, "worker-sessions", `${to}.json`), {
      name: to, harness: spawnOpts.harness, spawnedPid: pid,
      spawnedAt: new Date().toISOString(), briefId: id, logPath, promptPath,
      model: spawnOpts.model, reasoning: spawnOpts.reasoning,
      maxTurns: spawnOpts.maxTurns, auto: spawnOpts.auto,
      allowTools: spawnOpts.allowTools, cwd, cmd: spawnOpts.cmd,
      ...snapExtra,
      harnessSessionId: preId || undefined,
      idSource: preId ? "preassigned" : undefined,
      capturedAt: preId ? new Date().toISOString() : undefined,
      respawnCount: 0,
    });
  } catch {}
  return { pid, logPath, promptPath };
}

// Respawn boot: same name + same conversation, new process. The catch-up
// brief points at the original prompt file and the same reply thread, so a
// resumed worker continues instead of restarting. Returns
// { pid, logPath, promptPath, attempt }. Binding keeps the original
// briefId/harnessSessionId; spawnedAt refreshes to the new pid launch and
// respawnCount increments.
export function bootRespawnedWorker(d, spawnOpts, { to, briefId, from, sessionId, attempt, origPromptPath, extraBody, logDir, launchMeta }) { // respawn slice 2
  const { harness, cwd, root } = spawnOpts;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const catchup = buildRespawnBrief({
    name: to, attempt, origPromptPath, briefId,
    harnessSessionId: sessionId, harness, workerAuto: from, extraBody,
  });
  const promptPath = path.join(logDir, `${to}-${stamp}.respawn.md`);
  fs.writeFileSync(promptPath, catchup + "\n");
  const logPath = path.join(logDir, `${to}-${stamp}.log`);
  const meta = normalizeLaunchMeta(launchMeta, spawnOpts);
  try {
    fs.writeFileSync(logPath, managedBootHeader("respawn", { name: to, at: new Date().toISOString(), briefId, harness, promptPath, attempt, meta }));
  } catch {}
  const scrub = scrubChildEnv(process.env, spawnOpts);
  const childEnv = { ...scrub.env, CREWBUS_DIR: d.root, CREWBUS_AGENT: to };
  if (meta && meta.crewId) childEnv.CREWBUS_CREW_ID = meta.crewId;
  if (meta && meta.runId) childEnv.CREWBUS_RUN_ID = meta.runId;
  applyClaudePermissionEnv(childEnv, harness, spawnOpts.auto);
  const shimDir = ensureBoardCliShim(d);
  if (shimDir) {
    const pKey = Object.keys(childEnv).find((k) => k.toUpperCase() === "PATH") || "PATH";
    const curPath = childEnv[pKey] || "";
    const newPath = curPath ? `${shimDir}${path.delimiter}${curPath}` : shimDir;
    childEnv[pKey] = newPath;
    if (process.platform === "win32") {
      childEnv.PATH = newPath;
      childEnv.Path = newPath;
    }
  }
  if (!scrub.kept && scrub.scrubbed.length > 0) {
    process.stderr.write(`crewbus: scrubbed ${scrub.scrubbed.length} credential var(s) from ${to}'s environment (${scrub.scrubbed.slice(0, 5).join(", ")}${scrub.scrubbed.length > 5 ? ", …" : ""}) — --keep-env to inherit, --allow-env to keep listed names\n`);
  }
  // A respawned worker usually died mid-turn: let harness resume continue
  // the interrupted turn instead of starting fresh (no-op when the last
  // turn completed).
  if (harness === "claude") childEnv.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = "1";
  if (harness === "deepseek" && (spawnOpts.model || spawnOpts.reasoning)) writeDeepSeekModelOverlay(root, spawnOpts.model, spawnOpts.reasoning);
  if (harness === "qwen" && spawnOpts.reasoning) writeQwenReasoningOverlay(root, spawnOpts.reasoning);
  const target = buildRespawnTarget({ ...spawnOpts, name: to, promptPath, prompt: catchup, sessionId });
  if (target.env) Object.assign(childEnv, target.env);
  const { pid } = launchWorkerProcess({ exe: target.exe, args: target.args, shell: target.shell, cwd, env: childEnv, logPath, stdinPath: target.stdinPath });
  // New pid + new launch stamp: spawnedAt must track the process the record
  // now points at, or the recycled-pid guard reads the fresh worker as stale.
  // briefId/spawnedBy stay original.
  const now = new Date().toISOString();
  touchAgent(d, to, { spawnedPid: pid, spawnedAt: now, lastDir: cwd, ...metaAgentFields(meta) });
  let prev = null;
  try {
    prev = readWorkerSession(d, to);
  } catch {}
  try {
    fs.mkdirSync(path.join(d.root, "worker-sessions"), { recursive: true });
    const snapExtra = snapshotExtraFields(spawnOpts, {}, meta);
    const prevLaunch = (prev && prev.launchSpec && typeof prev.launchSpec === "object") ? prev.launchSpec : {};
    const pick = (k) => (snapExtra[k] !== undefined ? snapExtra[k] : (prev && prev[k]));
    const mergedSpec = { ...prevLaunch, ...(snapExtra.launchSpec || {}) };
    for (const k of ["harness", "model", "reasoning", "maxTurns", "auto", "allowTools", "cwd"]) {
      if (mergedSpec[k] === undefined) {
        const v = k === "harness" ? (harness || (prev && prev.harness)) : (spawnOpts[k] ?? (prev && prev[k]));
        if (v !== undefined) mergedSpec[k] = v;
      }
    }
    writeJson(workerSessionPath(d, to), {
      ...(prev || {}),
      name: to, spawnedPid: pid, spawnedAt: now, logPath, promptPath,
      harness: harness || (prev && prev.harness),
      cwd: cwd || (prev && prev.cwd),
      model: spawnOpts.model ?? (prev && prev.model),
      reasoning: spawnOpts.reasoning ?? (prev && prev.reasoning),
      maxTurns: spawnOpts.maxTurns ?? (prev && prev.maxTurns),
      auto: spawnOpts.auto ?? (prev && prev.auto),
      allowTools: spawnOpts.allowTools ?? (prev && prev.allowTools),
      keepEnv: snapExtra.keepEnv !== undefined ? snapExtra.keepEnv : (prev && prev.keepEnv),
      allowEnv: pick("allowEnv"),
      worktree: pick("worktree"),
      branch: pick("branch"),
      lifetime: pick("lifetime"),
      budgetTokens: pick("budgetTokens"),
      budgetMinutes: pick("budgetMinutes"),
      deadlineAt: pick("deadlineAt"),
      quotaScope: pick("quotaScope"),
      launchSpec: mergedSpec,
      ...metaAgentFields(meta),
      respawnCount: ((prev && prev.respawnCount) || 0) + 1,
      lastRespawnAt: now,
    });
  } catch {}
  return { pid, logPath, promptPath, attempt };
}

export function workerStatus(d, name, lines) { // line 4381
  let doc = null;
  try {
    doc = readJson(path.join(d.agents, `${name}.json`));
  } catch {}
  if (!doc || !doc.name) return { name, known: false };
  const pid = doc.spawnedPid;
  let alive = null;
  if (typeof pid === "number") alive = pidAlive(pid);
  // Recycled-pid guard: a live pid whose process started after we spawned
  // (reboot + OS pid reuse) is not our worker. Null = unverifiable on this
  // platform (keep the old kill-0 verdict); false overrides alive to dead.
  // Skew covers ps 1s granularity and spawn/status clock gaps on one box.
  // Shared with doctor's reconcile hint (which must stay read-only, so the
  // verdict helper is pure: process-table reads only, no status writes).
  let aliveVerified = null;
  let pidStale = false;
  if (alive === true && typeof pid === "number") {
    const since = doc.spawnedAt ? Date.parse(doc.spawnedAt) : NaN;
    if (!Number.isNaN(since)) {
      const started = pidStartTime(pid);
      if (started !== null) {
        aliveVerified = started <= since + PID_START_SKEW_MS;
        pidStale = !aliveVerified;
        if (pidStale) alive = false;
      }
    }
  }
  const ws = syncWorkerSession(d, name);
  let reply = null;
  let acked = false;
  if (doc.spawnedBy && doc.briefId) {
    // Checkpoints thread on the brief too but are progress, not the final
    // summary — they must not trip "reply landed".
    const inbox = readVisible(d, doc.spawnedBy).filter((m) => m.from === name && m.replyTo === doc.briefId && !isCheckpoint(m));
    if (inbox.length > 0) {
      const r = inbox[inbox.length - 1];
      reply = { id: r.id, at: r.at, head: String(r.body || "").slice(0, 200) };
      try {
        fs.accessSync(path.join(d.root, "acked", doc.spawnedBy, `${r.id}.json`));
        acked = true;
      } catch {}
    }
  }
    let logPath = null;
    let logSize = null;
    let logMtimeMs = null;
    let tail = [];
    try {
      const files = fs.readdirSync(path.join(d.root, "logs"))
        .filter((f) => f.startsWith(`${name}-`) && f.endsWith(".log"))
        .sort();
      if (files.length > 0) {
        logPath = path.join(d.root, "logs", files[files.length - 1]);
        try {
          const st = fs.statSync(logPath);
          logSize = st.size;
          logMtimeMs = st.mtimeMs;
        } catch {}
        const content = fs.readFileSync(logPath, "utf8").split(/\r?\n/);
      if (content.length > 0 && content[content.length - 1] === "") content.pop();
      tail = content.slice(-Math.max(lines, 0));
    }
  } catch {}
  // Budgets + dead-man deadlines (§4.4.7): recorded at spawn, warned here.
  // Token spend is estimated from log bytes (chars/4); time from budgetSince.
  let budget = null;
  if (doc.budgetTokens !== undefined || doc.budgetMinutes !== undefined || doc.deadlineAt) {
    let logChars = 0;
    try {
      if (logPath) logChars = fs.statSync(logPath).size;
    } catch {}
    const tokensEst = Math.floor(logChars / 4);
    const since = doc.budgetSince ? Date.parse(doc.budgetSince) : NaN;
    const elapsedMin = Number.isNaN(since) ? null : (Date.now() - since) / 60000;
    const overTokens = doc.budgetTokens !== undefined && tokensEst > Number(doc.budgetTokens);
    const overMinutes = doc.budgetMinutes !== undefined && elapsedMin !== null && elapsedMin > Number(doc.budgetMinutes);
    const pastDeadline = doc.deadlineAt ? Date.now() > Date.parse(doc.deadlineAt) : false;
    budget = { tokensEst, budgetTokens: doc.budgetTokens ?? null, budgetMinutes: doc.budgetMinutes ?? null, elapsedMin, deadlineAt: doc.deadlineAt || null, overTokens, overMinutes, pastDeadline, exceeded: !!(overTokens || overMinutes || pastDeadline) };
  }
  // Freehand-style self-readable meter: always computed even when unbudgeted.
  // Prefers exact counters from <session>/freehand/meter.json for Tier 2 freehand workers.
  let meter = null;
  const freehandMeterPath = path.join(d.root, "worker-sessions", name, "freehand", "meter.json");
  try {
    if (fs.existsSync(freehandMeterPath)) {
      const exact = readJson(freehandMeterPath);
      if (exact && typeof exact === "object") {
        meter = { source: "freehand", ...exact };
      }
    }
  } catch {}
  if (!meter) {
    const tokensEst = Math.floor((logSize || 0) / 4);
    const sinceStr = doc.budgetSince || doc.spawnedAt;
    const sinceMs = sinceStr ? Date.parse(sinceStr) : NaN;
    const elapsedMin = Number.isNaN(sinceMs) ? null : Number(Math.max(0, (Date.now() - sinceMs) / 60000).toFixed(3));
    meter = { source: "estimated", tokensEst, elapsedMin };
  }
  const driver = cleanHarnessDriver(doc.spawnedHarness) || cleanHarnessDriver(ws && ws.harness) || undefined;
    return {
      name, known: true, pid: pid || null, alive, aliveVerified, pidStale, spawnedBy: doc.spawnedBy || null,
      driver,
      spawnedHarness: driver || undefined,
      harnessSessionId: (ws && ws.harnessSessionId) || null,
      respawnCount: (ws && ws.respawnCount) || 0,
      briefId: doc.briefId || null, spawnedAt: doc.spawnedAt || null,
      logSize, logMtimeMs,
      logIdleMs: logMtimeMs !== null ? Math.max(0, Date.now() - logMtimeMs) : null,
    lifetime: doc.spawnedLifetime || "oneshot",
    worktree: doc.spawnedWorktree || null, branch: doc.spawnedBranch || null,
    lastSeen: doc.lastSeen || null, reply, acked, logPath, tail, budget, meter,
  };
}

export async function killWorkers(d, names) {
  const out = [];
  for (const name of names) {
    let doc = null;
    try {
      doc = readJson(path.join(d.agents, `${name}.json`));
    } catch {}
    if (!doc || typeof doc.spawnedPid !== "number") {
      out.push({ name, result: "no-pid" });
      continue;
    }
    const pid = doc.spawnedPid;
    if (!pidAlive(pid)) {
      out.push({ name, result: "already-exited", pid });
      continue;
    }
    const r = await killLaneProcess(pid, {
      recordHostId: doc.hostId,
      recordBootId: doc.bootId,
      startedAt: doc.spawnedAt,
    });
    if (r.result === "killed" || r.result === "already-exited" || r.result === "kill-failed" || r.result === "still-alive") {
      out.push({ name, result: r.result, pid, ...(r.detail ? { detail: r.detail } : {}) });
    } else if (r.result === "pid-stale" || r.result === "boot-mismatch" || r.result === "host-mismatch") {
      out.push({ name, result: "pid-stale", pid, detail: r.detail || "pid identity mismatch — nothing killed" });
    } else {
      out.push({ name, result: r.result, pid });
    }
  }
  return out;
}

export function defaultMaxTurnsFor(harness, raw) { // line 1172
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") return Number(raw);
  if (harness === "claude" || harness === "grok" || harness === "qwen") return 50;
  return undefined;
}
