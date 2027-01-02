#!/usr/bin/env node
// bin/lib/freehand.js — Zero-dependency native Freehand harness driver.
// Implements the Freehand thesis (arXiv:2612.02442v2) and small-model extensions
// (docs/FREEHAND_SMALL_MODELS_SPEC.md):
//   - pure (default): ~200-word static prompt, single bash tool, editable transcript.json
//   - assist (opt-in): $PATH shims (cb-read, cb-patch, cb-find, cb-ctx), window-proportional
//     spill, fact-only footer, one-shot recovery hints, disposable relay legs, --verify-cmd
//   - guided (opt-in): assist + structured read_file/edit_file/search tool schemas
//
// Zero npm dependencies: Node >=18 built-ins only (fetch, crypto, fs, child_process).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scrubChildEnv } from "./spawn.js";
import { cbFind, cbPatch, cbRead, installHelperShims } from "./freehand-helpers.js";

export const OUTPUT_SPILL_LIMIT = 40_000;
export const DEFAULT_TIMEOUT_S = 120;
export const MIN_TIMEOUT_S = 1;
export const MAX_TIMEOUT_S = 86_400;
export const VALID_FREEHAND_MODES = Object.freeze(["pure", "assist", "guided"]);

export const FREEHAND_SYSTEM_PROMPT = [
  "You are an autonomous software agent running inside the Crewbus Freehand harness.",
  "You have one tool: `bash(command, timeout_s?)`. Set `timeout_s` per command (1 to 86400 seconds, default 120).",
  "On timeout, the entire process group is terminated.",
  "If combined stdout and stderr exceed 40,000 characters, the full output is written to `$FREEHAND_SESSION/log/outputs/<call-id>.log` and the inline result is middle-truncated with the file path included.",
  "Your conversation history is persisted in native provider format at `$FREEHAND_SESSION/transcript.json`.",
  "After each turn, its SHA-256 hash is recorded. After tool calls finish, if you edited `$FREEHAND_SESSION/transcript.json`, the harness loads your edited version (preserving messages appended during the current turn). Invalid JSON is ignored with a note. If the provider rejects an edited transcript, the harness rolls back to the last accepted snapshot.",
  "Automatic compaction is disabled. A one-line resource meter footer is appended after each turn.",
  "Replying with no tool call ends the session cleanly.",
  "Environment variables `FREEHAND_SESSION`, `CREWBUS_DIR`, and `CREWBUS_AGENT` are available in bash.",
  "API credentials stay in the parent runner process and are excluded from the bash environment.",
].join("\n");

export const FREEHAND_ASSIST_PROMPT_SUFFIX =
  "Helper commands are on $PATH: `cb-read <file> [start] [end]`, `cb-patch <file> --old-file <p> --new-file <q>`, `cb-find <pattern> [dir] [--glob <g>]`, and `cb-ctx stats|prune <range>|shrink-outputs <max-chars>`.";

export const FREEHAND_BASH_TOOL = Object.freeze({
  name: "bash",
  description: "Execute a shell command in the workspace. Returns stdout, stderr, and exit code.",
  input_schema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The bash command to execute." },
      timeout_s: { type: "number", description: "Timeout in seconds (1 to 86400, default 120)." },
    },
    required: ["command"],
  },
});

export const FREEHAND_GUIDED_TOOLS = Object.freeze([
  {
    name: "read_file",
    description: "Read a bounded, line-numbered slice of a file.",
    input_schema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Path to the file." },
        start: { type: "number", description: "1-based start line (default 1)." },
        end: { type: "number", description: "1-based end line (optional)." },
      },
      required: ["file"],
    },
  },
  {
    name: "edit_file",
    description: "Exact-match replace in a file. Rejects ambiguous matches unless all=true.",
    input_schema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Path to the file." },
        old_text: { type: "string", description: "Exact text to replace." },
        new_text: { type: "string", description: "Replacement text." },
        all: { type: "boolean", description: "Replace all occurrences if true." },
      },
      required: ["file", "old_text", "new_text"],
    },
  },
  {
    name: "search",
    description: "Search for a pattern across files, skipping .git and node_modules.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex or literal search pattern." },
        dir: { type: "string", description: "Directory to search (default '.')." },
        glob: { type: "string", description: "Optional filename glob filter." },
      },
      required: ["pattern"],
    },
  },
]);

export function normalizeFreehandMode(raw) {
  const m = String(raw || "pure").trim().toLowerCase();
  return VALID_FREEHAND_MODES.includes(m) ? m : "pure";
}

export function buildSystemPrompt(mode = "pure") {
  if (mode === "assist" || mode === "guided") {
    return `${FREEHAND_SYSTEM_PROMPT}\n${FREEHAND_ASSIST_PROMPT_SUFFIX}`;
  }
  return FREEHAND_SYSTEM_PROMPT;
}

export function buildToolList(mode = "pure") {
  if (mode === "guided") {
    return [FREEHAND_BASH_TOOL, ...FREEHAND_GUIDED_TOOLS];
  }
  return [FREEHAND_BASH_TOOL];
}

export function computeSpillLimit(contextWindow, mode = "pure") {
  if ((mode === "assist" || mode === "guided") && Number(contextWindow) > 0) {
    return Math.max(4_000, Math.min(OUTPUT_SPILL_LIMIT, Math.floor(Number(contextWindow) * 0.15 * 4)));
  }
  return OUTPUT_SPILL_LIMIT;
}

export function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

export function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

export function middleTruncate(text, limit = OUTPUT_SPILL_LIMIT) {
  if (text.length <= limit) return text;
  const keep = Math.max(0, Math.floor((limit - 120) / 2));
  const omitted = text.length - keep * 2;
  return `${text.slice(0, keep)}\n... [${omitted} chars omitted] ...\n${text.slice(text.length - keep)}`;
}

export function clampTimeoutS(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_TIMEOUT_S;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_S;
  return Math.min(MAX_TIMEOUT_S, Math.max(MIN_TIMEOUT_S, Math.floor(n)));
}

export function buildSafeBashEnv(baseEnv = process.env, extraRemove = [], extraPathDir = null) {
  const env = scrubChildEnv(baseEnv);
  const block = new Set(["OPENAI_API_KEY", "ANTHROPIC_API_KEY", ...extraRemove.filter(Boolean)]);
  for (const k of block) delete env[k];
  if (extraPathDir) {
    const sep = process.platform === "win32" ? ";" : ":";
    env.PATH = env.PATH ? `${extraPathDir}${sep}${env.PATH}` : extraPathDir;
  }
  return env;
}

export function killProcessGroup(pid) {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
    } catch {}
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export function runBashTool({ command, timeout_s, cwd, sessionDir, callId, env, extraScrub = [], extraPathDir = null, spillLimit = OUTPUT_SPILL_LIMIT, signal = null }) {
  const timeoutS = clampTimeoutS(timeout_s);
  const safeCallId = String(callId || `call_${Date.now()}`).replace(/[^a-zA-Z0-9_.-]/g, "_");
  const childEnv = buildSafeBashEnv(env || process.env, extraScrub, extraPathDir);
  if (sessionDir) childEnv.FREEHAND_SESSION = sessionDir;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ exitCode: 130, timedOut: false, aborted: true, output: "[harness] aborted.", overflowPath: null });
      return;
    }
    const isWin = process.platform === "win32";
    const shell = isWin ? (process.env.COMSPEC || "cmd.exe") : "/bin/bash";
    const shellArgs = isWin ? ["/d", "/s", "/c", `"${String(command)}"`] : ["-lc", String(command)];
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const chunks = [];

    const child = spawn(shell, shellArgs, {
      cwd: cwd || process.cwd(),
      env: childEnv,
      detached: !isWin,
      windowsVerbatimArguments: isWin,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const onAbort = () => {
      aborted = true;
      killProcessGroup(child.pid);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid);
    }, timeoutS * 1000);

    const onData = (buf) => chunks.push(buf);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    const finish = (exitCode, errMsg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      let output = Buffer.concat(chunks).toString("utf8");
      if (errMsg) output = output ? `${output}\n${errMsg}` : errMsg;
      if (timedOut) output = `${output}\n[harness] command timed out after ${timeoutS}s and process group was killed.`;
      if (aborted) output = `${output}\n[harness] command aborted.`;

      let overflowPath = null;
      if (output.length > spillLimit && sessionDir) {
        overflowPath = path.join(sessionDir, "log", "outputs", `${safeCallId}.log`);
        fs.mkdirSync(path.dirname(overflowPath), { recursive: true });
        fs.writeFileSync(overflowPath, output, "utf8");
        output = `${middleTruncate(output, spillLimit)}\n[harness] full output (${output.length} chars) written to ${overflowPath}`;
      } else if (output.length > spillLimit) {
        output = middleTruncate(output, spillLimit);
      }

      resolve({
        exitCode: aborted ? 130 : (timedOut ? 124 : (exitCode ?? 1)),
        timedOut,
        aborted,
        output,
        overflowPath,
      });
    };

    child.on("error", (err) => finish(127, err.message));
    child.on("close", (code) => finish(code));
  });
}

function getGitDirtyCount(cwd) {
  try {
    const res = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", timeout: 200 });
    if (res.status !== 0 || !res.stdout) return null;
    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
    return lines.length;
  } catch {
    return null;
  }
}

export class RecoveryHintTracker {
  constructor() {
    this.lastCmdNorm = null;
    this.cmdFailStreak = 0;
    this.cmdHintFired = false;
    this.malformedStreak = 0;
    this.malformedHintFired = false;
    this.ctx75Fired = false;
    this.lastPatchFile = null;
    this.patchFailStreak = 0;
    this.patchHintFired = false;
  }

  recordCommand(command, exitCode) {
    const norm = String(command || "").trim().replace(/\s+/g, " ");
    if (exitCode !== 0) {
      if (norm === this.lastCmdNorm) {
        this.cmdFailStreak += 1;
      } else {
        this.lastCmdNorm = norm;
        this.cmdFailStreak = 1;
        this.cmdHintFired = false;
      }
      if (this.cmdFailStreak >= 3 && !this.cmdHintFired) {
        this.cmdHintFired = true;
        return "[harness] note: identical command failed 3x. Inspect state or try a different approach (or checkpoint & escalate if blocked).";
      }
    } else {
      this.lastCmdNorm = null;
      this.cmdFailStreak = 0;
      this.cmdHintFired = false;
    }
    return null;
  }

  recordMalformed(isMalformed) {
    if (isMalformed) {
      this.malformedStreak += 1;
      if (this.malformedStreak >= 2 && !this.malformedHintFired) {
        this.malformedHintFired = true;
        return "[harness] note: 2 malformed calls in a row. For multi-line edits, write temp files or use cb-patch.";
      }
    } else {
      this.malformedStreak = 0;
      this.malformedHintFired = false;
    }
    return null;
  }

  recordPatchResult(file, ok) {
    if (!ok && file) {
      if (file === this.lastPatchFile) {
        this.patchFailStreak += 1;
      } else {
        this.lastPatchFile = file;
        this.patchFailStreak = 1;
        this.patchHintFired = false;
      }
      if (this.patchFailStreak >= 2 && !this.patchHintFired) {
        this.patchHintFired = true;
        return `[harness] note: cb-patch missed twice on ${file}. Re-read lines with cb-read before retrying.`;
      }
    } else {
      this.lastPatchFile = null;
      this.patchFailStreak = 0;
      this.patchHintFired = false;
    }
    return null;
  }

  checkContext(contextTokens, contextWindow) {
    if (!contextWindow || contextWindow <= 0) return null;
    const ratio = contextTokens / contextWindow;
    if (ratio >= 0.75 && !this.ctx75Fired) {
      this.ctx75Fired = true;
      const pct = Math.round(ratio * 100);
      return `[harness] note: context at ${pct}% (${contextTokens}/${contextWindow}). You can run cb-ctx shrink-outputs 1500 / cb-ctx prune, or let leg rollover start a clean window at 85%.`;
    }
    if (ratio < 0.65) {
      this.ctx75Fired = false;
    }
    return null;
  }
}

export class TranscriptManager {
  constructor(sessionDir, initialMessages = []) {
    this.sessionDir = sessionDir;
    this.transcriptPath = path.join(sessionDir, "transcript.json");
    this.messages = Array.isArray(initialMessages) ? structuredClone(initialMessages) : [];
    this.acceptedSnapshot = structuredClone(this.messages);
    this.lastHash = null;
  }

  loadFromDisk() {
    if (!fs.existsSync(this.transcriptPath)) return false;
    const raw = fs.readFileSync(this.transcriptPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("transcript.json must be a JSON array");
    this.messages = parsed;
    this.acceptedSnapshot = structuredClone(parsed);
    this.lastHash = sha256(raw);
    return true;
  }

  save() {
    const raw = JSON.stringify(this.messages, null, 2);
    atomicWriteFile(this.transcriptPath, raw);
    this.lastHash = sha256(raw);
    return this.lastHash;
  }

  markAccepted() {
    this.acceptedSnapshot = structuredClone(this.messages);
  }

  rollback() {
    this.messages = structuredClone(this.acceptedSnapshot);
    this.save();
    return this.messages.length;
  }

  checkReload(currentTurnAppends = []) {
    if (!fs.existsSync(this.transcriptPath)) {
      return { reloaded: false, note: null };
    }
    const raw = fs.readFileSync(this.transcriptPath, "utf8");
    const hash = sha256(raw);
    if (hash === this.lastHash) {
      return { reloaded: false, note: null };
    }
    const oldLen = this.messages.length;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        return {
          reloaded: false,
          error: "transcript.json must be a JSON array",
          note: "[harness] ignored edited transcript.json (root value must be a JSON array)",
        };
      }
      this.messages = [...parsed, ...currentTurnAppends];
      this.save();
      return {
        reloaded: true,
        oldCount: oldLen,
        newCount: parsed.length,
        note: `[harness] loaded your edited transcript.json (${oldLen} -> ${parsed.length} items)`,
      };
    } catch (err) {
      return {
        reloaded: false,
        error: err.message,
        note: `[harness] ignored invalid transcript.json edit (${err.message})`,
      };
    }
  }
}

export class Meter {
  constructor(sessionDir, startedAtMs = Date.now(), { contextWindow = null } = {}) {
    this.sessionDir = sessionDir;
    this.meterPath = path.join(sessionDir, "meter.json");
    this.startedAtMs = startedAtMs;
    this.contextWindow = contextWindow ? Number(contextWindow) : null;
    this.turn = 0;
    this.contextTokens = 0;
    this.inputTokens = 0;
    this.cachedTokens = 0;
    this.outputTokens = 0;
    this.costUsd = 0;
    this.leg = 1;
    this.failStreak = 0;
    this.verifyAttempts = 0;
    this.exitReason = null;
  }

  load() {
    if (!fs.existsSync(this.meterPath)) return false;
    try {
      const data = JSON.parse(fs.readFileSync(this.meterPath, "utf8"));
      if (!data || typeof data !== "object") return false;
      this.turn = Number(data.turn) || 0;
      this.contextTokens = Number(data.contextTokens) || 0;
      this.inputTokens = Number(data.inputTokens) || 0;
      this.cachedTokens = Number(data.cachedTokens) || 0;
      this.outputTokens = Number(data.outputTokens) || 0;
      this.costUsd = Number(data.costUsd) || 0;
      this.leg = Number(data.leg) >= 1 ? Number(data.leg) : 1;
      this.failStreak = Number(data.failStreak) || 0;
      this.verifyAttempts = Number(data.verifyAttempts) || 0;
      this.exitReason = data.exitReason ?? null;
      if (data.startedAt) {
        const parsed = Date.parse(data.startedAt);
        if (Number.isFinite(parsed)) this.startedAtMs = parsed;
      }
      if (this.contextWindow === null && data.contextWindow) {
        this.contextWindow = Number(data.contextWindow);
      }
      return true;
    } catch {
      return false;
    }
  }

  recordTurn({ inputTokens = 0, cachedTokens = 0, outputTokens = 0, contextTokens, costUsd = 0 } = {}) {
    this.turn += 1;
    this.inputTokens += Number(inputTokens) || 0;
    this.cachedTokens += Number(cachedTokens) || 0;
    this.outputTokens += Number(outputTokens) || 0;
    this.contextTokens = contextTokens !== undefined ? Number(contextTokens) || 0 : Number(inputTokens) || 0;
    this.costUsd += Number(costUsd) || 0;
    this.persist();
  }

  elapsedMin(nowMs = Date.now()) {
    return Math.max(0, (nowMs - this.startedAtMs) / 60000);
  }

  snapshot(nowMs = Date.now()) {
    return {
      turn: this.turn,
      contextTokens: this.contextTokens,
      contextWindow: this.contextWindow,
      inputTokens: this.inputTokens,
      cachedTokens: this.cachedTokens,
      outputTokens: this.outputTokens,
      costUsd: Number(this.costUsd.toFixed(6)),
      elapsedMin: Number(this.elapsedMin(nowMs).toFixed(3)),
      leg: this.leg,
      failStreak: this.failStreak,
      verifyAttempts: this.verifyAttempts,
      exitReason: this.exitReason,
      startedAt: new Date(this.startedAtMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
  }

  formatFooter(nowMs = Date.now(), { dirtyCount = null } = {}) {
    const mins = this.elapsedMin(nowMs).toFixed(1);
    const cost = this.costUsd.toFixed(4);
    const ctxPart = this.contextWindow
      ? `context ${this.contextTokens}/${this.contextWindow} (${Math.round((this.contextTokens / this.contextWindow) * 100)}%) tokens`
      : `context ${this.contextTokens} tokens`;
    const extras = [];
    if (this.failStreak > 0) extras.push(`fail-streak ${this.failStreak}`);
    if (dirtyCount !== null && dirtyCount !== undefined) extras.push(`dirty ${dirtyCount}`);
    const extraStr = extras.length ? ` | ${extras.join(" | ")}` : "";
    return `[harness] turn ${this.turn} | ${ctxPart} | total in ${this.inputTokens} (cached ${this.cachedTokens}) out ${this.outputTokens} | $${cost} | ${mins} min elapsed${extraStr}`;
  }

  persist(nowMs = Date.now()) {
    if (!this.sessionDir) return;
    atomicWriteFile(this.meterPath, JSON.stringify(this.snapshot(nowMs), null, 2));
  }
}

export function archiveRelayLeg({ sessionDir, legNumber, transcriptMessages, brief, cwd }) {
  const legsDir = path.join(sessionDir, "log", "legs");
  fs.mkdirSync(legsDir, { recursive: true });
  const legPath = path.join(legsDir, `leg-${legNumber}.json`);
  atomicWriteFile(legPath, JSON.stringify(transcriptMessages, null, 2));

  let gitStatus = "";
  let gitDiffStat = "";
  try {
    const st = spawnSync("git", ["status", "--short"], { cwd, encoding: "utf8", timeout: 1000 });
    if (st.status === 0) gitStatus = (st.stdout || "").trim();
    const df = spawnSync("git", ["diff", "--stat"], { cwd, encoding: "utf8", timeout: 1000 });
    if (df.status === 0) gitDiffStat = (df.stdout || "").trim();
  } catch {}

  const parts = [
    `[harness] Leg ${legNumber + 1} (rolled over from leg ${legNumber}).`,
    `Previous raw transcript archived at: ${legPath}`,
    `Overflow logs directory: ${path.join(sessionDir, "log", "outputs")}`,
  ];
  if (brief) parts.push("", "Original brief:", String(brief));
  if (gitStatus) parts.push("", "git status --short:", gitStatus);
  if (gitDiffStat) parts.push("", "git diff --stat:", gitDiffStat);
  return { legPath, seedPrompt: parts.join("\n") };
}

export function executeGuidedTool(name, input, cwd) {
  if (name === "read_file") {
    if (!input || typeof input.file !== "string" || !input.file.trim()) {
      return { ok: false, output: "[harness] invalid read_file args: 'file' (string) is required." };
    }
    return cbRead({ file: input.file, start: input.start, end: input.end, cwd });
  }
  if (name === "edit_file") {
    if (!input || typeof input.file !== "string" || typeof input.old_text !== "string" || typeof input.new_text !== "string") {
      return { ok: false, output: "[harness] invalid edit_file args: 'file', 'old_text', and 'new_text' (strings) are required." };
    }
    return cbPatch({ file: input.file, oldText: input.old_text, newText: input.new_text, all: !!input.all, cwd });
  }
  if (name === "search") {
    if (!input || typeof input.pattern !== "string" || !input.pattern.trim()) {
      return { ok: false, output: "[harness] invalid search args: 'pattern' (string) is required." };
    }
    return cbFind({ pattern: input.pattern, dir: input.dir || ".", glob: input.glob, cwd });
  }
  return { ok: false, output: `[harness] unknown tool "${name}".` };
}

export function resolveProviderCredentials({ provider, apiBase, apiKeyEnv, env = process.env }) {
  const normProvider = String(provider || "openai").toLowerCase();
  const isAnthropic = normProvider === "anthropic";
  const defaultBase = isAnthropic ? "https://api.anthropic.com" : "https://api.openai.com";
  const base = (apiBase || defaultBase).replace(/\/+$/, "");

  const parsedBase = new URL(base);
  const parsedDefault = new URL(defaultBase);
  const isNativeHost = parsedBase.origin === parsedDefault.origin;

  let keyEnv = apiKeyEnv ? String(apiKeyEnv).trim() : "";
  if (!keyEnv) {
    if (!isNativeHost) {
      throw new Error(`refusing to forward default API key to custom api_base ${parsedBase.origin}; pass explicit --api-key-env`);
    }
    keyEnv = isAnthropic ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  }

  const apiKey = env[keyEnv] || "";
  if (!apiKey) {
    throw new Error(`missing API key in environment variable ${keyEnv}`);
  }
  return { provider: normProvider, apiBase: base, apiKeyEnv: keyEnv, apiKey, isNativeHost };
}

export function extractAssistantText(provider, assistantMessage) {
  if (!assistantMessage) return "";
  const content = assistantMessage.content;
  if (typeof content === "string") return content;
  if (provider === "anthropic" && Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
  }
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && (b.type === "text" || typeof b === "string"))
      .map((b) => (typeof b === "string" ? b : b.text || ""))
      .join("");
  }
  return "";
}

export async function callProvider({ provider, apiBase, apiKey, model, systemPrompt, messages, tools = [FREEHAND_BASH_TOOL], maxOutputTokens = 8192, fetchImpl = fetch, signal = null }) {
  const allowedNames = new Set(tools.map((t) => t.name));

  if (provider === "anthropic") {
    const fetchOpts = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: Number(maxOutputTokens) > 0 ? Number(maxOutputTokens) : 8192,
        system: systemPrompt,
        tools,
        messages,
      }),
    };
    if (signal) fetchOpts.signal = signal;
    const res = await fetchImpl(`${apiBase}/v1/messages`, fetchOpts);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}: ${(json && json.error && json.error.message) || text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    const content = Array.isArray(json.content) ? json.content : [];
    const toolCalls = content
      .filter((b) => b && b.type === "tool_use")
      .map((b) => ({
        id: b.id,
        name: b.name || "unknown",
        input: b.input && typeof b.input === "object" ? b.input : {},
        unknownTool: !allowedNames.has(b.name),
      }));
    const assistantMessage = { role: "assistant", content };
    const usage = json.usage || {};
    return {
      assistantMessage,
      toolCalls,
      usage: {
        inputTokens: usage.input_tokens || 0,
        cachedTokens: usage.cache_read_input_tokens || 0,
        outputTokens: usage.output_tokens || 0,
        contextTokens: (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0),
      },
    };
  }

  // OpenAI Chat Completions (and compatible endpoints)
  const openaiTools = tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
  const openaiFetchOpts = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: systemPrompt }, ...messages],
      tools: openaiTools,
    }),
  };
  if (signal) openaiFetchOpts.signal = signal;
  const res = await fetchImpl(`${apiBase}/v1/chat/completions`, openaiFetchOpts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}: ${(json && json.error && json.error.message) || text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  const choice = (json.choices && json.choices[0]) || {};
  const msg = choice.message || { role: "assistant", content: "" };
  const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const toolCalls = rawCalls
    .filter((tc) => tc && tc.function)
    .map((tc) => {
      const name = tc.function.name || "unknown";
      let input = {};
      let parseError = null;
      if (allowedNames.has(name)) {
        try {
          input = JSON.parse(tc.function.arguments || "{}");
        } catch (err) {
          parseError = err.message || "invalid JSON";
        }
      }
      return {
        id: tc.id || `call_${Date.now()}`,
        name,
        input,
        unknownTool: !allowedNames.has(name),
        parseError,
      };
    });
  const usage = json.usage || {};
  const cachedTokens = (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0;
  return {
    assistantMessage: msg,
    toolCalls,
    usage: {
      inputTokens: usage.prompt_tokens || 0,
      cachedTokens,
      outputTokens: usage.completion_tokens || 0,
      contextTokens: usage.prompt_tokens || 0,
    },
  };
}

export async function runFreehandLoop({
  sessionDir,
  cwd,
  provider = "openai",
  apiBase,
  apiKeyEnv,
  model,
  prompt,
  maxTurns = 50,
  maxOutputTokens = 8192,
  freehandMode = "pure",
  contextWindow = null,
  legThreshold = 0.85,
  noLegReset = false,
  verifyCmd = null,
  maxVerifyRetries = 2,
  resume = false,
  resetVerifyAttempts = false,
  onEvent = null,
  signal = null,
  fetchImpl = fetch,
  env = process.env,
}) {
  const emit = typeof onEvent === "function" ? onEvent : () => {};
  fs.mkdirSync(sessionDir, { recursive: true });
  const mode = normalizeFreehandMode(freehandMode);
  const isAssisted = mode === "assist" || mode === "guided";
  const shimDir = isAssisted ? installHelperShims(sessionDir) : null;
  const spillLimit = computeSpillLimit(contextWindow, mode);
  const systemPrompt = buildSystemPrompt(mode);
  const tools = buildToolList(mode);
  const creds = resolveProviderCredentials({ provider, apiBase, apiKeyEnv, env });
  const transcript = new TranscriptManager(sessionDir);
  const meter = new Meter(sessionDir, Date.now(), { contextWindow });
  if (resume) {
    meter.load();
    if (resetVerifyAttempts) meter.verifyAttempts = 0;
  }
  const hints = isAssisted ? new RecoveryHintTracker() : null;
  const ctxWin = contextWindow ? Number(contextWindow) : null;
  const threshold = Math.min(0.95, Math.max(0.5, Number(legThreshold) || 0.85));
  let lastAssistantText = "";

  if (resume && fs.existsSync(transcript.transcriptPath)) {
    transcript.loadFromDisk();
    if (prompt) transcript.messages.push({ role: "user", content: prompt });
  } else if (prompt) {
    transcript.messages.push({ role: "user", content: prompt });
  }
  transcript.save();

  for (let turn = 0; turn < maxTurns; turn++) {
    if (signal?.aborted) {
      meter.exitReason = "aborted";
      meter.persist();
      return { exitReason: "aborted", meter: meter.snapshot(), footer: meter.formatFooter(), transcriptPath: transcript.transcriptPath, assistantText: lastAssistantText };
    }
    let resp;
    try {
      resp = await callProvider({
        provider: creds.provider,
        apiBase: creds.apiBase,
        apiKey: creds.apiKey,
        model: model || (creds.provider === "anthropic" ? "claude-sonnet-4-5" : "gpt-4.1"),
        systemPrompt,
        messages: transcript.messages,
        tools,
        maxOutputTokens,
        fetchImpl,
        signal,
      });
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") {
        meter.exitReason = "aborted";
        meter.persist();
        return { exitReason: "aborted", meter: meter.snapshot(), footer: meter.formatFooter(), transcriptPath: transcript.transcriptPath, assistantText: lastAssistantText };
      }
      if (err.status && err.status >= 400 && err.status < 500 && err.status !== 429) {
        transcript.rollback();
        transcript.messages.push({
          role: "user",
          content: `[harness] provider rejected transcript (${err.message}); rolled back to last accepted snapshot.`,
        });
        transcript.save();
      }
      throw err;
    }

    transcript.markAccepted();
    meter.recordTurn(resp.usage);
    const dirtyCount = isAssisted && cwd ? getGitDirtyCount(cwd) : null;
    const footer = meter.formatFooter(Date.now(), { dirtyCount });
    const currentTurnAppends = [resp.assistantMessage];
    const assistantText = extractAssistantText(creds.provider, resp.assistantMessage);
    if (assistantText) {
      lastAssistantText = assistantText;
      emit({ type: "assistant", text: assistantText });
    }

    if (resp.toolCalls.length === 0) {
      // Optional host-side deterministic stop gate (--verify-cmd)
      if (verifyCmd) {
        const vRes = await runBashTool({
          command: verifyCmd,
          timeout_s: 120,
          cwd,
          sessionDir,
          callId: `verify_${meter.verifyAttempts + 1}`,
          env,
          extraScrub: [creds.apiKeyEnv],
          extraPathDir: shimDir,
          spillLimit,
          signal,
        });
        emit({ type: "verify", attempt: meter.verifyAttempts + 1, maxRetries: Number(maxVerifyRetries), exitCode: vRes.exitCode });
        if (vRes.aborted || signal?.aborted) {
          meter.exitReason = "aborted";
          meter.persist();
          return { exitReason: "aborted", meter: meter.snapshot(), footer, transcriptPath: transcript.transcriptPath, assistantText: lastAssistantText };
        }
        if (vRes.exitCode === 0) {
          meter.exitReason = "completed";
          meter.persist();
          transcript.messages.push(resp.assistantMessage);
          transcript.save();
          return { exitReason: "completed", meter: meter.snapshot(), footer, transcriptPath: transcript.transcriptPath, assistantText: lastAssistantText };
        }
        meter.verifyAttempts += 1;
        transcript.messages.push(resp.assistantMessage);
        if (meter.verifyAttempts > Number(maxVerifyRetries)) {
          meter.exitReason = "verify_failed";
          meter.persist();
          transcript.save();
          return { exitReason: "verify_failed", meter: meter.snapshot(), footer, transcriptPath: transcript.transcriptPath, assistantText: lastAssistantText };
        }
        transcript.messages.push({
          role: "user",
          content: `[harness] exit held: verify command failed (exit ${vRes.exitCode}, attempt ${meter.verifyAttempts}/${maxVerifyRetries}):\n${middleTruncate(vRes.output, 4000)}`,
        });
        transcript.save();
        continue;
      }

      meter.exitReason = "completed";
      meter.persist();
      transcript.messages.push(resp.assistantMessage);
      transcript.save();
      return { exitReason: "completed", meter: meter.snapshot(), footer, transcriptPath: transcript.transcriptPath, assistantText: lastAssistantText };
    }

    for (const tc of resp.toolCalls) {
      const notes = [];
      let content;
      const toolStartMs = Date.now();
      if (tc.unknownTool) {
        const pointer = isAssisted ? " Use bash with cb-read / cb-patch / cb-find on $PATH." : "";
        content = `[harness] unknown tool "${tc.name}". Only ${[...tools.map((t) => t.name)].join(", ")} registered.${pointer}`;
        emit({ type: "note", text: content });
        if (hints) {
          const h = hints.recordMalformed(true);
          if (h) { notes.push(h); emit({ type: "note", text: h }); }
        }
      } else if (tc.parseError) {
        content = `[harness] invalid JSON arguments for ${tc.name} (${tc.parseError}).`;
        emit({ type: "note", text: content });
        if (hints) {
          const h = hints.recordMalformed(true);
          if (h) { notes.push(h); emit({ type: "note", text: h }); }
        }
      } else if (mode === "guided" && tc.name !== "bash") {
        if (hints) hints.recordMalformed(false);
        emit({ type: "tool_start", name: tc.name, command: null, input: tc.input });
        const gRes = executeGuidedTool(tc.name, tc.input, cwd);
        const exitCode = gRes.ok ? 0 : 1;
        emit({ type: "tool_end", name: tc.name, exitCode, durationMs: Date.now() - toolStartMs });
        content = `[exit ${exitCode}]\n${gRes.output}`;
        meter.failStreak = gRes.ok ? 0 : meter.failStreak + 1;
        if (hints && tc.name === "edit_file") {
          const h = hints.recordPatchResult(tc.input.file, gRes.ok);
          if (h) { notes.push(h); emit({ type: "note", text: h }); }
        }
      } else {
        if (hints) hints.recordMalformed(false);
        const cmdStr = tc.input.command || "";
        emit({ type: "tool_start", name: "bash", command: cmdStr, input: tc.input });
        const result = await runBashTool({
          command: cmdStr,
          timeout_s: tc.input.timeout_s,
          cwd,
          sessionDir,
          callId: tc.id,
          env,
          extraScrub: [creds.apiKeyEnv],
          extraPathDir: shimDir,
          spillLimit,
          signal,
        });
        emit({ type: "tool_end", name: "bash", exitCode: result.exitCode, durationMs: Date.now() - toolStartMs });
        meter.failStreak = result.exitCode === 0 ? 0 : meter.failStreak + 1;
        content = `[exit ${result.exitCode}]\n${result.output}`;
        if (result.aborted || signal?.aborted) {
          meter.exitReason = "aborted";
          meter.persist();
          return { exitReason: "aborted", meter: meter.snapshot(), footer, transcriptPath: transcript.transcriptPath, assistantText: lastAssistantText };
        }
        if (hints) {
          const h = hints.recordCommand(cmdStr, result.exitCode);
          if (h) { notes.push(h); emit({ type: "note", text: h }); }
        }
      }

      if (hints) {
        const ctxNote = hints.checkContext(meter.contextTokens, ctxWin);
        if (ctxNote) { notes.push(ctxNote); emit({ type: "note", text: ctxNote }); }
      }
      meter.persist();
      const updatedFooter = meter.formatFooter(Date.now(), { dirtyCount });
      const noteBlock = notes.length ? `\n${notes.join("\n")}` : "";
      const fullContent = `${content}${noteBlock}\n${updatedFooter}`;

      if (creds.provider === "anthropic") {
        currentTurnAppends.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: tc.id, content: fullContent }],
        });
      } else {
        currentTurnAppends.push({
          role: "tool",
          tool_call_id: tc.id,
          content: fullContent,
        });
      }
    }

    const reload = transcript.checkReload(currentTurnAppends);
    if (!reload.reloaded) {
      transcript.messages.push(...currentTurnAppends);
      if (reload.note) { transcript.messages.push({ role: "user", content: reload.note }); emit({ type: "note", text: reload.note }); }
      transcript.save();
    } else if (reload.note) {
      transcript.messages.push({ role: "user", content: reload.note });
      emit({ type: "note", text: reload.note });
      transcript.save();
    }

    // Disposable relay leg rollover (replaces blind LLM auto-compaction)
    if (isAssisted && !noLegReset && ctxWin && meter.contextTokens >= threshold * ctxWin) {
      const fromLeg = meter.leg;
      const archived = archiveRelayLeg({
        sessionDir,
        legNumber: fromLeg,
        transcriptMessages: transcript.messages,
        brief: prompt,
        cwd,
      });
      meter.leg += 1;
      meter.contextTokens = Math.floor(archived.seedPrompt.length / 4);
      meter.persist();
      emit({ type: "leg_rollover", fromLeg, toLeg: meter.leg, archivePath: archived.legPath });
      transcript.messages = [{ role: "user", content: archived.seedPrompt }];
      transcript.markAccepted();
      transcript.save();
    }
  }

  meter.exitReason = "max_turns";
  meter.persist();
  return { exitReason: "max_turns", meter: meter.snapshot(), footer: meter.formatFooter(), transcriptPath: transcript.transcriptPath, assistantText: lastAssistantText };
}

export function parseFreehandFlags(args = [], { allowLists = false, getFlag: getFlagFn = null } = {}) {
  const readFlag = getFlagFn || ((argv, flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 && argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith("--") ? argv[i + 1] : undefined;
  });

  const provider = readFlag(args, "--provider");
  const apiBase = readFlag(args, "--api-base");
  const apiKeyEnv = readFlag(args, "--api-key-env");
  const freehandModeRaw = readFlag(args, "--freehand-mode");
  const freehandModes = freehandModeRaw
    ? String(freehandModeRaw).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];
  if (!allowLists && freehandModes.length > 1) {
    throw new Error(`--freehand-mode accepts a single value here (got "${freehandModeRaw}")`);
  }
  for (const m of freehandModes) {
    if (m !== "pure" && m !== "assist" && m !== "guided") {
      throw new Error(`unknown --freehand-mode "${m}" (want pure|assist|guided)`);
    }
  }

  const contextWindowRaw = readFlag(args, "--context-window");
  const contextWindows = contextWindowRaw
    ? String(contextWindowRaw).split(",").map((s) => Number(s.trim()))
    : [];
  if (!allowLists && contextWindows.length > 1) {
    throw new Error(`--context-window accepts a single value here (got "${contextWindowRaw}")`);
  }
  for (const cw of contextWindows) {
    if (!(cw > 0)) {
      throw new Error("--context-window must be a positive integer");
    }
  }

  const legThresholdRaw = readFlag(args, "--leg-threshold");
  const legThreshold = legThresholdRaw === undefined ? undefined : Number(legThresholdRaw);
  if (legThreshold !== undefined && !(legThreshold >= 0.5 && legThreshold <= 0.95)) {
    throw new Error("--leg-threshold must be between 0.5 and 0.95");
  }

  const noLegReset = args.includes("--no-leg-reset");
  const verifyCmd = readFlag(args, "--verify-cmd");

  const maxVerifyRetriesRaw = readFlag(args, "--max-verify-retries");
  const maxVerifyRetries = maxVerifyRetriesRaw === undefined ? undefined : Number(maxVerifyRetriesRaw);
  if (maxVerifyRetries !== undefined && !(Number.isInteger(maxVerifyRetries) && maxVerifyRetries >= 0)) {
    throw new Error("--max-verify-retries must be an integer >= 0");
  }

  const maxOutputTokensRaw = readFlag(args, "--max-output-tokens");
  const maxOutputTokens = maxOutputTokensRaw === undefined ? undefined : Number(maxOutputTokensRaw);
  if (maxOutputTokens !== undefined && !(maxOutputTokens > 0)) {
    throw new Error("--max-output-tokens must be a positive integer");
  }

  return {
    provider,
    apiBase,
    apiKeyEnv,
    freehandModes,
    freehandMode: freehandModes[0],
    contextWindows,
    contextWindow: contextWindows[0],
    legThreshold,
    noLegReset,
    verifyCmd,
    maxVerifyRetries,
    maxOutputTokens,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--resume") { opts.resume = true; continue; }
    if (a === "--no-leg-reset") { opts.noLegReset = true; continue; }
    if (a.startsWith("--") && i + 1 < argv.length) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      opts[key] = argv[++i];
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const sessionDir = opts.session || process.env.FREEHAND_SESSION || path.join(process.cwd(), ".freehand-session");
  let prompt = opts.prompt || "";
  if (!prompt && opts.promptFile && fs.existsSync(opts.promptFile)) {
    prompt = fs.readFileSync(opts.promptFile, "utf8");
  }
  runFreehandLoop({
    sessionDir,
    cwd: opts.cwd || process.cwd(),
    provider: opts.provider || "openai",
    apiBase: opts.apiBase,
    apiKeyEnv: opts.apiKeyEnv,
    model: opts.model,
    prompt,
    maxTurns: opts.maxTurns ? Number(opts.maxTurns) : 50,
    maxOutputTokens: opts.maxOutputTokens ? Number(opts.maxOutputTokens) : 8192,
    freehandMode: opts.freehandMode || "pure",
    contextWindow: opts.contextWindow ? Number(opts.contextWindow) : null,
    legThreshold: opts.legThreshold ? Number(opts.legThreshold) : 0.85,
    noLegReset: !!opts.noLegReset,
    verifyCmd: opts.verifyCmd || null,
    maxVerifyRetries: opts.maxVerifyRetries !== undefined ? Number(opts.maxVerifyRetries) : 2,
    resume: !!opts.resume,
  })
    .then((res) => {
      process.stdout.write(`${res.footer}\n`);
      process.exit(res.exitReason === "verify_failed" ? 1 : 0);
    })
    .catch((err) => {
      process.stderr.write(`freehand error: ${err.message}\n`);
      process.exit(1);
    });
}
