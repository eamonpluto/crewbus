#!/usr/bin/env node
// bin/lib/freehand.js — Zero-dependency native Freehand harness driver.
// Implements the Freehand thesis (arXiv:2612.02442v2):
//   - ~200-word static descriptive system prompt (session-independent for prefix caching)
//   - Single tool: bash(command, timeout_s?) with process-group timeout & output spill
//   - Editable native-schema transcript.json with SHA-256 reload & API-rejection rollback
//   - One-line per-turn meter footer + atomic meter.json ledger
//   - Host-pinned credentials & scrubbed child bash environment
//
// Zero npm dependencies: Node >=18 built-ins only (fetch, crypto, fs, child_process).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scrubChildEnv } from "./spawn.js";

export const OUTPUT_SPILL_LIMIT = 40_000;
export const DEFAULT_TIMEOUT_S = 120;
export const MIN_TIMEOUT_S = 1;
export const MAX_TIMEOUT_S = 86_400;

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

export const FREEHAND_BASH_TOOL = Object.freeze({
  name: "bash",
  description: "Execute a shell command in the workspace. Returns stdout, stderr, and exit code.",
  input_schema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "The bash command to execute.",
      },
      timeout_s: {
        type: "number",
        description: "Timeout in seconds (1 to 86400, default 120).",
      },
    },
    required: ["command"],
  },
});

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

export function buildSafeBashEnv(baseEnv = process.env, extraRemove = []) {
  const env = scrubChildEnv(baseEnv);
  const block = new Set(["OPENAI_API_KEY", "ANTHROPIC_API_KEY", ...extraRemove.filter(Boolean)]);
  for (const k of block) delete env[k];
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

export function runBashTool({ command, timeout_s, cwd, sessionDir, callId, env, extraScrub = [] }) {
  const timeoutS = clampTimeoutS(timeout_s);
  const safeCallId = String(callId || `call_${Date.now()}`).replace(/[^a-zA-Z0-9_.-]/g, "_");
  const childEnv = buildSafeBashEnv(env || process.env, extraScrub);
  if (sessionDir) childEnv.FREEHAND_SESSION = sessionDir;

  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shell = isWin ? (process.env.COMSPEC || "cmd.exe") : "/bin/bash";
    const shellArgs = isWin ? ["/d", "/s", "/c", `"${String(command)}"`] : ["-lc", String(command)];
    let settled = false;
    let timedOut = false;
    const chunks = [];

    const child = spawn(shell, shellArgs, {
      cwd: cwd || process.cwd(),
      env: childEnv,
      detached: !isWin,
      windowsVerbatimArguments: isWin,
      stdio: ["ignore", "pipe", "pipe"],
    });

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
      let output = Buffer.concat(chunks).toString("utf8");
      if (errMsg) output = output ? `${output}\n${errMsg}` : errMsg;
      if (timedOut) output = `${output}\n[harness] command timed out after ${timeoutS}s and process group was killed.`;

      let overflowPath = null;
      if (output.length > OUTPUT_SPILL_LIMIT && sessionDir) {
        overflowPath = path.join(sessionDir, "log", "outputs", `${safeCallId}.log`);
        fs.mkdirSync(path.dirname(overflowPath), { recursive: true });
        fs.writeFileSync(overflowPath, output, "utf8");
        output = `${middleTruncate(output, OUTPUT_SPILL_LIMIT)}\n[harness] full output (${output.length} chars) written to ${overflowPath}`;
      } else if (output.length > OUTPUT_SPILL_LIMIT) {
        output = middleTruncate(output, OUTPUT_SPILL_LIMIT);
      }

      resolve({
        exitCode: timedOut ? 124 : (exitCode ?? 1),
        timedOut,
        output,
        overflowPath,
      });
    };

    child.on("error", (err) => finish(127, err.message));
    child.on("close", (code) => finish(code));
  });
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
  constructor(sessionDir, startedAtMs = Date.now()) {
    this.sessionDir = sessionDir;
    this.meterPath = path.join(sessionDir, "meter.json");
    this.startedAtMs = startedAtMs;
    this.turn = 0;
    this.contextTokens = 0;
    this.inputTokens = 0;
    this.cachedTokens = 0;
    this.outputTokens = 0;
    this.costUsd = 0;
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
      inputTokens: this.inputTokens,
      cachedTokens: this.cachedTokens,
      outputTokens: this.outputTokens,
      costUsd: Number(this.costUsd.toFixed(6)),
      elapsedMin: Number(this.elapsedMin(nowMs).toFixed(3)),
      startedAt: new Date(this.startedAtMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    };
  }

  formatFooter(nowMs = Date.now()) {
    const mins = this.elapsedMin(nowMs).toFixed(1);
    const cost = this.costUsd.toFixed(4);
    return `[harness] turn ${this.turn} | context ${this.contextTokens} tokens | total in ${this.inputTokens} (cached ${this.cachedTokens}) out ${this.outputTokens} | $${cost} | ${mins} min elapsed`;
  }

  persist(nowMs = Date.now()) {
    if (!this.sessionDir) return;
    atomicWriteFile(this.meterPath, JSON.stringify(this.snapshot(nowMs), null, 2));
  }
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

export async function callProvider({ provider, apiBase, apiKey, model, systemPrompt, messages, maxOutputTokens = 8192, fetchImpl = fetch }) {
  if (provider === "anthropic") {
    const res = await fetchImpl(`${apiBase}/v1/messages`, {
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
        tools: [FREEHAND_BASH_TOOL],
        messages,
      }),
    });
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
        unknownTool: b.name !== "bash",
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
  const openaiTools = [{
    type: "function",
    function: {
      name: FREEHAND_BASH_TOOL.name,
      description: FREEHAND_BASH_TOOL.description,
      parameters: FREEHAND_BASH_TOOL.input_schema,
    },
  }];
  const res = await fetchImpl(`${apiBase}/v1/chat/completions`, {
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
  });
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
      if (name === "bash") {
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
        unknownTool: name !== "bash",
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
  resume = false,
  fetchImpl = fetch,
  env = process.env,
}) {
  fs.mkdirSync(sessionDir, { recursive: true });
  const creds = resolveProviderCredentials({ provider, apiBase, apiKeyEnv, env });
  const transcript = new TranscriptManager(sessionDir);
  const meter = new Meter(sessionDir);

  if (resume && fs.existsSync(transcript.transcriptPath)) {
    transcript.loadFromDisk();
    if (prompt) {
      transcript.messages.push({ role: "user", content: prompt });
    }
  } else if (prompt) {
    transcript.messages.push({ role: "user", content: prompt });
  }
  transcript.save();

  for (let turn = 0; turn < maxTurns; turn++) {
    let resp;
    try {
      resp = await callProvider({
        provider: creds.provider,
        apiBase: creds.apiBase,
        apiKey: creds.apiKey,
        model: model || (creds.provider === "anthropic" ? "claude-sonnet-4-5" : "gpt-4.1"),
        systemPrompt: FREEHAND_SYSTEM_PROMPT,
        messages: transcript.messages,
        maxOutputTokens,
        fetchImpl,
      });
    } catch (err) {
      // On API rejection (4xx excluding 429), roll back to last accepted snapshot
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
    const footer = meter.formatFooter();
    const currentTurnAppends = [resp.assistantMessage];

    if (resp.toolCalls.length === 0) {
      transcript.messages.push(resp.assistantMessage);
      transcript.save();
      return { exitReason: "completed", meter: meter.snapshot(), footer, transcriptPath: transcript.transcriptPath };
    }

    for (const tc of resp.toolCalls) {
      let content;
      if (tc.unknownTool) {
        content = `[harness] unknown tool "${tc.name}". Only bash(command, timeout_s?) is registered.\n${footer}`;
      } else if (tc.parseError) {
        content = `[harness] invalid JSON arguments for bash (${tc.parseError}). Pass {"command": "..."}.\n${footer}`;
      } else {
        const result = await runBashTool({
          command: tc.input.command || "",
          timeout_s: tc.input.timeout_s,
          cwd,
          sessionDir,
          callId: tc.id,
          env,
          extraScrub: [creds.apiKeyEnv],
        });
        content = `[exit ${result.exitCode}]\n${result.output}\n${footer}`;
      }
      if (creds.provider === "anthropic") {
        currentTurnAppends.push({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: tc.id, content }],
        });
      } else {
        currentTurnAppends.push({
          role: "tool",
          tool_call_id: tc.id,
          content,
        });
      }
    }

    const reload = transcript.checkReload(currentTurnAppends);
    if (!reload.reloaded) {
      transcript.messages.push(...currentTurnAppends);
      if (reload.note) {
        transcript.messages.push({ role: "user", content: reload.note });
      }
      transcript.save();
    } else if (reload.note) {
      transcript.messages.push({ role: "user", content: reload.note });
      transcript.save();
    }
  }

  return { exitReason: "max_turns", meter: meter.snapshot(), footer: meter.formatFooter(), transcriptPath: transcript.transcriptPath };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--resume") { opts.resume = true; continue; }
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
    resume: !!opts.resume,
  })
    .then((res) => {
      process.stdout.write(`${res.footer}\n`);
      process.exit(0);
    })
    .catch((err) => {
      process.stderr.write(`freehand error: ${err.message}\n`);
      process.exit(1);
    });
}
