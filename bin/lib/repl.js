import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { getFlag } from "./store.js";
import { Meter, parseFreehandFlags, runFreehandLoop } from "./freehand.js";
import { detectHarnessBinaries } from "./launch.js";

function sha256_12(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex").slice(0, 12);
}

/**
 * Resolve session directory and board attachment without creating .crewbus/ in random repos.
 */
export function resolveReplSession({
  cwd = process.cwd(),
  args = [],
  env = process.env,
  findBoardUpward,
  boardDir,
}) {
  const explicitBoard = getFlag(args, "--board");
  const isGlobal = args.includes("--global");
  const agentName = getFlag(args, "--from") || "lead";
  const explicitSession = getFlag(args, "--session");
  const resume = args.includes("--resume");

  let attachedBoard = null;
  if (explicitBoard || isGlobal) {
    attachedBoard = typeof boardDir === "function" ? boardDir(args) : (explicitBoard ? path.resolve(explicitBoard) : null);
  } else if (typeof findBoardUpward === "function") {
    attachedBoard = findBoardUpward(cwd);
  }

  let sessionDir;
  let ephemeral = false;
  if (attachedBoard) {
    sessionDir = explicitSession
      ? path.resolve(explicitSession)
      : env.FREEHAND_SESSION
        ? path.resolve(env.FREEHAND_SESSION)
        : path.join(attachedBoard, "worker-sessions", agentName);
  } else {
    ephemeral = true;
    const hash = sha256_12(path.resolve(cwd));
    if (explicitSession) {
      sessionDir = path.resolve(explicitSession);
    } else if (env.FREEHAND_SESSION) {
      sessionDir = path.resolve(env.FREEHAND_SESSION);
    } else if (resume) {
      sessionDir = path.join(os.homedir(), ".crewbus", "repl", hash);
    } else {
      sessionDir = path.join(os.tmpdir(), `crewbus-repl-${hash}`);
    }
  }

  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  return { attachedBoard, sessionDir, ephemeral, agentName, resume };
}

/**
 * Auto-detect Freehand provider and API key presence without gating REPL startup.
 */
export function detectReplProvider({ provider, apiBase, apiKeyEnv, env = process.env } = {}) {
  const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY);
  const hasOpenai = Boolean(env.OPENAI_API_KEY);
  const hasExplicitKeyEnv = apiKeyEnv ? Boolean(env[apiKeyEnv]) : false;

  let resolvedProvider = provider ? String(provider).trim().toLowerCase() : "";
  if (!resolvedProvider) {
    if (!apiBase && hasAnthropic && !hasOpenai) {
      resolvedProvider = "anthropic";
    } else {
      resolvedProvider = "openai";
    }
  }

  let keyEnv = apiKeyEnv;
  if (!keyEnv) {
    keyEnv = resolvedProvider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  }

  const hasApiKey = apiKeyEnv
    ? hasExplicitKeyEnv
    : resolvedProvider === "anthropic"
      ? hasAnthropic
      : hasOpenai;

  return {
    provider: resolvedProvider,
    keyEnv,
    hasApiKey,
    hasAnthropic,
    hasOpenai,
  };
}

export function formatReplPrompt(state) {
  if (state.useHarness && state.useHarness !== "freehand") {
    return `crewbus[${state.useHarness}]> `;
  }
  if (state.freehandMode && state.freehandMode !== "pure") {
    return `crewbus[${state.freehandMode}]> `;
  }
  return "crewbus> ";
}

export function getReadyHarnessNames(binsInput = null) {
  try {
    const bins = binsInput !== null ? binsInput : detectHarnessBinaries();
    if (Array.isArray(bins)) {
      return bins
        .filter((d) => d && d.found)
        .map((d) => d.driver || d.binary)
        .filter(Boolean);
    }
    return Object.entries(bins || {})
      .filter(([, info]) => info && (info.found || info.path || info === true))
      .map(([name]) => name);
  } catch {
    return [];
  }
}

function runCrewbusSubcommand(crewbusEntry, argv, cwd) {
  if (!crewbusEntry) {
    return { status: 1, error: "crewbus entry path not configured" };
  }
  return spawnSync(process.execPath, [crewbusEntry, ...argv], {
    cwd,
    stdio: "inherit",
  });
}

function archiveAndResetSession(sessionDir) {
  const transcriptPath = path.join(sessionDir, "transcript.json");
  const meterPath = path.join(sessionDir, "meter.json");
  let archivedPath = null;

  if (fs.existsSync(transcriptPath)) {
    const raw = fs.readFileSync(transcriptPath, "utf8").trim();
    if (raw && raw !== "[]" && raw !== "{}") {
      const legsDir = path.join(sessionDir, "log", "legs");
      fs.mkdirSync(legsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      archivedPath = path.join(legsDir, `reset-${stamp}.json`);
      fs.writeFileSync(archivedPath, raw, "utf8");
    }
    fs.rmSync(transcriptPath, { force: true });
  }
  if (fs.existsSync(meterPath)) {
    fs.rmSync(meterPath, { force: true });
  }
  return archivedPath;
}

function saveKeyToEnvFile(keyEnv, keyValue) {
  const dir = path.join(os.homedir(), ".crewbus");
  const file = path.join(dir, "env");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lines = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith(`${keyEnv}=`))
    : [];
  lines.push(`${keyEnv}=${keyValue}`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  return file;
}

export async function handleSlashCommand(line, state, ctx) {
  const { write, cwd, crewbusEntry, askLine, findBoardUpward } = ctx;
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return { handled: false };

  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const restStr = trimmed.slice(parts[0].length).trim();

  switch (cmd) {
    case "/exit":
    case "/quit":
      return { handled: true, exit: true };

    case "/help": {
      const boardLabel = state.attachedBoard || "solo (ephemeral)";
      const modelLabel = state.model || "(provider default)";
      write([
        "Commands:",
        "  /help                         Show this help and active config",
        "  /use <harness>                Set target (freehand, claude, codex, opencode, ...)",
        "  /key                          Enter API key for Freehand (masked prompt)",
        "  /mode <pure|assist|guided>    Switch Freehand mode for next turns",
        "  /model <id>                   Switch model for next turns",
        "  /meter                        Show live token/cost/turn meter",
        "  /spawn <harness> <task...>    Lazily init board if needed & spawn agent",
        "  /board                        Show attached board status",
        "  /inbox                        Show inbox for active agent",
        "  /doctor                       Run crewbus doctor",
        "  /verify [cmd]                 Set or clear host-side stop gate command",
        "  /reset                        Archive transcript and start fresh",
        "  /exit | /quit                 Exit REPL",
        `Config: use=${state.useHarness} provider=${state.provider} model=${modelLabel} mode=${state.freehandMode} board=${boardLabel} session=${state.sessionDir}`,
      ].join("\n") + "\n");
      return { handled: true };
    }

    case "/use": {
      if (!restStr) {
        write(`Active target: ${state.useHarness} (usage: /use <harness>)\n`);
        return { handled: true };
      }
      state.useHarness = restStr.toLowerCase();
      write(`Switched target to ${state.useHarness}.\n`);
      return { handled: true };
    }

    case "/mode": {
      const m = restStr.toLowerCase();
      if (m !== "pure" && m !== "assist" && m !== "guided") {
        write(`Usage: /mode <pure|assist|guided> (current: ${state.freehandMode})\n`);
        return { handled: true };
      }
      state.freehandMode = m;
      write(`Switched Freehand mode to ${m}.\n`);
      return { handled: true };
    }

    case "/model": {
      if (!restStr) {
        write(`Active model: ${state.model || "(provider default)"} (usage: /model <id>)\n`);
        return { handled: true };
      }
      state.model = restStr;
      write(`Switched model to ${restStr}.\n`);
      return { handled: true };
    }

    case "/verify": {
      if (!restStr) {
        state.verifyCmd = null;
        write("Cleared verify command.\n");
      } else {
        state.verifyCmd = restStr;
        write(`Set verify command: ${restStr}\n`);
      }
      return { handled: true };
    }

    case "/meter": {
      const meter = new Meter(state.sessionDir, Date.now(), { contextWindow: state.contextWindow || null });
      const loaded = meter.load();
      if (!loaded) {
        write("No meter recorded yet in this session.\n");
      } else {
        write(`${meter.formatFooter()}\n`);
        write(`summary: turns=${meter.turn} leg=${meter.leg} exitReason=${meter.exitReason || "active"} failStreak=${meter.failStreak} verifyAttempts=${meter.verifyAttempts}\n`);
      }
      return { handled: true };
    }

    case "/reset": {
      const archived = archiveAndResetSession(state.sessionDir);
      state.hasPriorTurn = false;
      if (archived) {
        write(`Archived previous transcript to ${archived} and reset session.\n`);
      } else {
        write("Session reset.\n");
      }
      return { handled: true };
    }

    case "/key": {
      const chosenProvider = (restStr || state.provider || "openai").toLowerCase();
      const targetEnv = state.apiKeyEnv || (chosenProvider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY");
      const val = await askLine(`Enter value for ${targetEnv} (stored in memory, scrubbed from bash): `, { masked: true });
      if (!val) {
        write("No key entered.\n");
        return { handled: true };
      }
      state.env[targetEnv] = val;
      if (!state.apiKeyEnv) state.provider = chosenProvider;
      state.hasApiKey = true;
      const saveAns = await askLine(`Save ${targetEnv} to ~/.crewbus/env (0600)? [y/N]: `, { masked: false });
      if (/^y(es)?$/i.test(saveAns)) {
        const envPath = saveKeyToEnvFile(targetEnv, val);
        write(`Saved ${targetEnv} to ${envPath} (0600).\n`);
      } else {
        write(`Loaded ${targetEnv} into session memory only.\n`);
      }
      return { handled: true };
    }

    case "/board": {
      if (!state.attachedBoard) {
        write("Session is solo/ephemeral (no board attached). Run /spawn <harness> <task> to initialize one.\n");
        return { handled: true };
      }
      runCrewbusSubcommand(crewbusEntry, ["board", "--board", state.attachedBoard], cwd);
      return { handled: true };
    }

    case "/inbox": {
      if (!state.attachedBoard) {
        write("Session is solo/ephemeral (no board attached).\n");
        return { handled: true };
      }
      runCrewbusSubcommand(crewbusEntry, ["inbox", "--board", state.attachedBoard, "--from", state.agentName], cwd);
      return { handled: true };
    }

    case "/doctor": {
      runCrewbusSubcommand(crewbusEntry, ["doctor"], cwd);
      return { handled: true };
    }

    case "/spawn": {
      if (parts.length < 3) {
        write("Usage: /spawn <harness> <task...>\n");
        return { handled: true };
      }
      const harness = parts[1];
      const task = trimmed.slice(trimmed.indexOf(parts[1]) + parts[1].length).trim();
      if (!state.attachedBoard) {
        const initRes = runCrewbusSubcommand(crewbusEntry, ["init"], cwd);
        if (initRes.status !== 0) {
          write(`Failed to initialize board (exit ${initRes.status}).\n`);
          return { handled: true };
        }
        if (typeof findBoardUpward === "function") {
          state.attachedBoard = findBoardUpward(cwd);
        }
        if (!state.attachedBoard) {
          state.attachedBoard = path.join(cwd, ".crewbus");
        }
        state.ephemeral = false;
      }
      const spawnArgv = ["spawn", "--board", state.attachedBoard, "--harness", harness, "--body", task];
      runCrewbusSubcommand(crewbusEntry, spawnArgv, cwd);
      return { handled: true };
    }

    default:
      write(`Unknown command "${cmd}". Type /help for available commands.\n`);
      return { handled: true };
  }
}

export async function runRepl({
  cwd = process.cwd(),
  args = [],
  crewbusEntry = null,
  findBoardUpward = null,
  boardDir = null,
  version = "13.0.0",
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const write = (str) => output.write(str);

  let fhFlags;
  try {
    fhFlags = parseFreehandFlags(args, { allowLists: false, getFlag });
  } catch (err) {
    write(`error: ${err.message}\n`);
    return { exitCode: 1 };
  }

  const session = resolveReplSession({ cwd, args, env, findBoardUpward, boardDir });
  const providerInfo = detectReplProvider({
    provider: fhFlags.provider,
    apiBase: fhFlags.apiBase,
    apiKeyEnv: fhFlags.apiKeyEnv,
    env,
  });
  const readyHarnesses = getReadyHarnessNames();
  const maxTurnsRaw = getFlag(args, "--max-turns");
  const maxTurns = maxTurnsRaw !== undefined ? Number(maxTurnsRaw) : 50;
  const promptFlag = getFlag(args, "--prompt");
  const promptFileFlag = getFlag(args, "--prompt-file");
  let initialPrompt = promptFlag || "";
  if (!initialPrompt && promptFileFlag) {
    initialPrompt = fs.readFileSync(path.resolve(cwd, promptFileFlag), "utf8").trim();
  }

  const state = {
    attachedBoard: session.attachedBoard,
    sessionDir: session.sessionDir,
    ephemeral: session.ephemeral,
    agentName: session.agentName,
    hasPriorTurn: session.resume,
    useHarness: providerInfo.hasApiKey ? "freehand" : (readyHarnesses[0] || "freehand"),
    provider: providerInfo.provider,
    apiBase: fhFlags.apiBase,
    apiKeyEnv: fhFlags.apiKeyEnv,
    hasApiKey: providerInfo.hasApiKey,
    model: getFlag(args, "--model") || undefined,
    freehandMode: fhFlags.freehandMode || "pure",
    contextWindow: fhFlags.contextWindow || null,
    legThreshold: fhFlags.legThreshold !== undefined ? fhFlags.legThreshold : 0.85,
    noLegReset: Boolean(fhFlags.noLegReset),
    verifyCmd: fhFlags.verifyCmd || null,
    maxVerifyRetries: fhFlags.maxVerifyRetries !== undefined ? fhFlags.maxVerifyRetries : 2,
    maxOutputTokens: fhFlags.maxOutputTokens !== undefined ? fhFlags.maxOutputTokens : 8192,
    maxTurns: Number.isFinite(maxTurns) && maxTurns > 0 ? maxTurns : 50,
    env: { ...env },
  };

  // 2-line startup banner
  const boardLabel = state.attachedBoard ? state.attachedBoard : "solo (ephemeral)";
  const harnessSummary = readyHarnesses.length ? readyHarnesses.join(", ") : "none";
  const keySummary = state.hasApiKey ? `${state.provider} key ready` : "no API key";
  write(`crewbus v${version} | board: ${boardLabel} | harnesses: ${harnessSummary} | ${keySummary}\n`);
  write(`Hint: /help for commands, /spawn <harness> <task> to start a crew, /key to set an API key.\n`);

  const isTerminal = Boolean(input.isTTY && output.isTTY);
  const rl = readline.createInterface({
    input,
    output,
    terminal: isTerminal,
  });

  let activeAbort = null;
  let lastSigintMs = 0;
  let pendingAnswer = null;
  const origWriteToOutput = rl._writeToOutput;
  let maskOutput = false;
  rl._writeToOutput = function (str) {
    if (maskOutput && str !== "\n" && str !== "\r\n" && str !== "\r") return;
    if (typeof origWriteToOutput === "function") origWriteToOutput.call(rl, str);
  };

  function askLine(promptText, { masked = false } = {}) {
    return new Promise((resolve) => {
      const prevMask = maskOutput;
      maskOutput = false;
      output.write(promptText);
      maskOutput = Boolean(masked && isTerminal);
      pendingAnswer = (line) => {
        maskOutput = prevMask;
        if (masked && isTerminal) output.write("\n");
        resolve(String(line || "").trim());
      };
    });
  }

  const handleSigint = () => {
    if (pendingAnswer) {
      const resolve = pendingAnswer;
      pendingAnswer = null;
      maskOutput = false;
      output.write("\n");
      resolve("");
      return;
    }
    if (activeAbort) {
      activeAbort.abort();
      write("\n[aborting turn...]\n");
      return;
    }
    const now = Date.now();
    if (now - lastSigintMs < 1500) {
      write("\n");
      rl.close();
      return;
    }
    lastSigintMs = now;
    write("\n(Press Ctrl+C again or Ctrl+D to exit)\n");
    rl.setPrompt(formatReplPrompt(state));
    rl.prompt();
  };
  rl.on("SIGINT", handleSigint);

  async function processPrompt(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return;

    if (trimmed.startsWith("/")) {
      const res = await handleSlashCommand(trimmed, state, {
        write,
        cwd,
        crewbusEntry,
        askLine,
        findBoardUpward,
      });
      if (res.exit) rl.close();
      return;
    }

    // Path 1: outer CLI harness selected
    if (state.useHarness !== "freehand") {
      write(`Dispatching brief to ${state.useHarness} via /spawn...\n`);
      await handleSlashCommand(`/spawn ${state.useHarness} ${trimmed}`, state, {
        write,
        cwd,
        crewbusEntry,
        askLine,
        findBoardUpward,
      });
      return;
    }

    // Path 2/3: Freehand selected without an API key
    if (!state.hasApiKey) {
      if (readyHarnesses.length > 0) {
        write(`No API key set for Freehand (${state.provider}). Available harnesses: ${readyHarnesses.join(", ")}.\n`);
        write(`Run /use <harness>, /spawn <harness> <task>, or /key to enable Freehand.\n`);
      } else {
        write(`No API key set and no supported CLI harness found.\n`);
        write(`Run /key to enable Freehand, or install a CLI harness (claude, codex, opencode).\n`);
      }
      return;
    }

    // Run Freehand loop
    const abortController = new AbortController();
    activeAbort = abortController;
    try {
      const res = await runFreehandLoop({
        sessionDir: state.sessionDir,
        cwd,
        provider: state.provider,
        apiBase: state.apiBase,
        apiKeyEnv: state.apiKeyEnv,
        model: state.model,
        prompt: trimmed,
        maxTurns: state.maxTurns,
        maxOutputTokens: state.maxOutputTokens,
        freehandMode: state.freehandMode,
        contextWindow: state.contextWindow,
        legThreshold: state.legThreshold,
        noLegReset: state.noLegReset,
        verifyCmd: state.verifyCmd,
        maxVerifyRetries: state.maxVerifyRetries,
        resume: state.hasPriorTurn,
        resetVerifyAttempts: true,
        signal: abortController.signal,
        fetchImpl,
        env: state.env,
        onEvent(evt) {
          if (evt.type === "tool_start") {
            if (evt.command !== null && evt.command !== undefined) {
              write(`$ ${evt.command}`);
            } else {
              write(`${evt.name}`);
            }
          } else if (evt.type === "tool_end") {
            const label = evt.exitCode === 0 ? "exit 0" : `exit ${evt.exitCode}`;
            write(` -> ${label} (${evt.durationMs}ms)\n`);
          } else if (evt.type === "verify") {
            write(`[verify] attempt ${evt.attempt}/${evt.maxRetries} -> exit ${evt.exitCode}\n`);
          } else if (evt.type === "leg_rollover") {
            const base = evt.archivePath ? path.basename(evt.archivePath) : `leg-${evt.fromLeg}.json`;
            write(`[leg] archived ${base} -> starting leg-${evt.toLeg}\n`);
          } else if (evt.type === "note") {
            write(`${evt.text}\n`);
          }
        },
      });
      state.hasPriorTurn = true;
      if (res.assistantText) {
        write(`${res.assistantText}\n`);
      }
      if (res.footer) {
        write(`${res.footer}\n`);
      }
    } catch (err) {
      write(`error: ${err && err.message ? err.message : String(err)}\n`);
    } finally {
      activeAbort = null;
    }
  }

  if (initialPrompt) {
    await processPrompt(initialPrompt);
  }

  if (rl.closed) return { exitCode: 0 };

  const lineQueue = [];
  let draining = false;

  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (lineQueue.length > 0 && !rl.closed) {
        const nextLine = lineQueue.shift();
        await processPrompt(nextLine);
        if (!rl.closed && lineQueue.length === 0) {
          rl.setPrompt(formatReplPrompt(state));
          rl.prompt();
        }
      }
    } finally {
      draining = false;
    }
  }

  rl.setPrompt(formatReplPrompt(state));
  rl.prompt();

  await new Promise((resolve) => {
    rl.on("line", (line) => {
      if (pendingAnswer) {
        const resolveAnswer = pendingAnswer;
        pendingAnswer = null;
        resolveAnswer(line);
        return;
      }
      lineQueue.push(line);
      drainQueue();
    });
    rl.on("close", () => {
      if (pendingAnswer) {
        const resolveAnswer = pendingAnswer;
        pendingAnswer = null;
        resolveAnswer("");
      }
      const finish = () => {
        if (draining) {
          setTimeout(finish, 10);
          return;
        }
        resolve();
      };
      finish();
    });
  });

  return { exitCode: 0 };
}
