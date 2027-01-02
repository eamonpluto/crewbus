import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { VALUE_FLAGS, restArgs } from "../bin/lib/store.js";
import {
  Meter,
  extractAssistantText,
  parseFreehandFlags,
  runFreehandLoop,
} from "../bin/lib/freehand.js";
import {
  detectReplProvider,
  formatReplPrompt,
  getReadyHarnessNames,
  handleSlashCommand,
  resolveReplSession,
  runRepl,
} from "../bin/lib/repl.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const crewbusBin = path.join(repoRoot, "bin", "crewbus.js");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 1. VALUE_FLAGS includes Freehand flags so restArgs() skips their values
{
  const expected = [
    "--provider",
    "--api-base",
    "--api-key-env",
    "--freehand-mode",
    "--context-window",
    "--leg-threshold",
    "--verify-cmd",
    "--max-verify-retries",
    "--max-output-tokens",
    "--prompt",
    "--prompt-file",
  ];
  for (const f of expected) {
    assert.ok(VALUE_FLAGS.has(f), `VALUE_FLAGS missing ${f}`);
  }
  const rest = restArgs([
    "--provider", "anthropic",
    "--api-base", "https://example.test",
    "--api-key-env", "MY_KEY",
    "--freehand-mode", "assist",
    "--context-window", "32000",
    "--leg-threshold", "0.8",
    "--verify-cmd", "npm test",
    "--max-verify-retries", "3",
    "--max-output-tokens", "4096",
    "--prompt", "hi",
    "--prompt-file", "p.md",
    "positional",
  ]);
  assert.deepEqual(rest, ["positional"]);
}

// 2. Meter.load() restores counters and preserves leg >= 1
{
  const dir = makeTmpDir("cb-repl-meter-");
  try {
    const m1 = new Meter(dir, 1700000000000, { contextWindow: 16000 });
    m1.leg = 2;
    m1.failStreak = 3;
    m1.verifyAttempts = 1;
    m1.exitReason = "completed";
    m1.recordTurn({ inputTokens: 100, cachedTokens: 20, outputTokens: 50, contextTokens: 120, costUsd: 0.0123 });
    m1.persist();

    const m2 = new Meter(dir);
    assert.equal(m2.load(), true);
    assert.equal(m2.turn, 1);
    assert.equal(m2.inputTokens, 100);
    assert.equal(m2.cachedTokens, 20);
    assert.equal(m2.outputTokens, 50);
    assert.equal(m2.contextTokens, 120);
    assert.equal(m2.leg, 2);
    assert.equal(m2.failStreak, 3);
    assert.equal(m2.verifyAttempts, 1);
    assert.equal(m2.exitReason, "completed");
    assert.equal(m2.contextWindow, 16000);
    assert.ok(m2.formatFooter().includes("turn 1"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 3. extractAssistantText (Anthropic + OpenAI)
{
  assert.equal(
    extractAssistantText("anthropic", {
      role: "assistant",
      content: [
        { type: "text", text: "Hello " },
        { type: "tool_use", id: "t1", name: "bash", input: {} },
        { type: "text", text: "world!" },
      ],
    }),
    "Hello world!"
  );
  assert.equal(
    extractAssistantText("openai", { role: "assistant", content: "OpenAI reply" }),
    "OpenAI reply"
  );
  assert.equal(extractAssistantText("openai", { role: "assistant", content: null }), "");
}

// 4. parseFreehandFlags (allowLists false vs true)
{
  const single = parseFreehandFlags(["--freehand-mode", "assist", "--context-window", "32000"], { allowLists: false });
  assert.equal(single.freehandMode, "assist");
  assert.equal(single.contextWindow, 32000);
  assert.throws(() => parseFreehandFlags(["--freehand-mode", "pure,assist"], { allowLists: false }));
  const list = parseFreehandFlags(["--freehand-mode", "pure,assist", "--context-window", "8000,16000"], { allowLists: true });
  assert.deepEqual(list.freehandModes, ["pure", "assist"]);
  assert.deepEqual(list.contextWindows, [8000, 16000]);
}

// 5. Ephemeral session resolution does NOT create .crewbus/
{
  const cwd = makeTmpDir("cb-repl-cwd-");
  try {
    const res = resolveReplSession({ cwd, args: [], env: {}, findBoardUpward: () => null });
    assert.equal(res.attachedBoard, null);
    assert.equal(res.ephemeral, true);
    assert.equal(fs.existsSync(path.join(cwd, ".crewbus")), false);
    assert.equal(fs.existsSync(res.sessionDir), true);
    fs.rmSync(res.sessionDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// 6. Provider auto-detection
{
  assert.equal(detectReplProvider({ env: { ANTHROPIC_API_KEY: "a" } }).provider, "anthropic");
  assert.equal(detectReplProvider({ env: { ANTHROPIC_API_KEY: "a" } }).hasApiKey, true);
  assert.equal(detectReplProvider({ env: { OPENAI_API_KEY: "o" } }).provider, "openai");
  assert.equal(detectReplProvider({ env: { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o" } }).provider, "openai");
  assert.equal(detectReplProvider({ env: {} }).hasApiKey, false);
  assert.equal(detectReplProvider({ provider: "openai", apiKeyEnv: "CUSTOM_KEY", env: { CUSTOM_KEY: "x" } }).hasApiKey, true);
}

// 7. Slash commands (/mode, /model, /verify, /reset, /meter, /use, /exit)
{
  const sessionDir = makeTmpDir("cb-repl-slash-");
  try {
    let out = "";
    const write = (s) => { out += s; };
    const state = {
      attachedBoard: null,
      sessionDir,
      ephemeral: true,
      agentName: "lead",
      hasPriorTurn: true,
      useHarness: "freehand",
      provider: "openai",
      model: undefined,
      freehandMode: "pure",
      contextWindow: null,
      verifyCmd: null,
      env: {},
    };
    const ctx = { write, cwd: sessionDir, crewbusEntry: crewbusBin, findBoardUpward: () => null };

    assert.equal(formatReplPrompt(state), "crewbus> ");
    await handleSlashCommand("/mode assist", state, ctx);
    assert.equal(state.freehandMode, "assist");
    assert.equal(formatReplPrompt(state), "crewbus[assist]> ");

    await handleSlashCommand("/use claude", state, ctx);
    assert.equal(formatReplPrompt(state), "crewbus[claude]> ");
    await handleSlashCommand("/use freehand", state, ctx);

    await handleSlashCommand("/model gpt-4.1-mini", state, ctx);
    assert.equal(state.model, "gpt-4.1-mini");

    await handleSlashCommand("/verify echo ok", state, ctx);
    assert.equal(state.verifyCmd, "echo ok");
    await handleSlashCommand("/verify", state, ctx);
    assert.equal(state.verifyCmd, null);

    // Seed transcript & meter, verify /meter then /reset archives transcript
    fs.writeFileSync(path.join(sessionDir, "transcript.json"), JSON.stringify([{ role: "user", content: "hi" }]));
    const m = new Meter(sessionDir);
    m.recordTurn({ inputTokens: 10, outputTokens: 5 });
    await handleSlashCommand("/meter", state, ctx);
    assert.ok(out.includes("summary: turns=1"));

    await handleSlashCommand("/reset", state, ctx);
    assert.equal(fs.existsSync(path.join(sessionDir, "transcript.json")), false);
    assert.equal(fs.existsSync(path.join(sessionDir, "meter.json")), false);
    const legsDir = path.join(sessionDir, "log", "legs");
    assert.ok(fs.readdirSync(legsDir).some((f) => f.startsWith("reset-")));

    const exitRes = await handleSlashCommand("/exit", state, ctx);
    assert.equal(exitRes.exit, true);
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

// 8. runFreehandLoop emits onEvent and returns assistantText + supports AbortSignal
{
  const sessionDir = makeTmpDir("cb-repl-loop-");
  try {
    const events = [];
    const fetchMock = async () => ({
      ok: true,
      text: async () => JSON.stringify({
        choices: [{ message: { role: "assistant", content: "All done!" } }],
        usage: { prompt_tokens: 40, completion_tokens: 10 },
      }),
    });
    const res = await runFreehandLoop({
      sessionDir,
      cwd: sessionDir,
      provider: "openai",
      prompt: "say hi",
      fetchImpl: fetchMock,
      env: { OPENAI_API_KEY: "test-key" },
      onEvent: (e) => events.push(e),
    });
    assert.equal(res.exitReason, "completed");
    assert.equal(res.assistantText, "All done!");
    assert.ok(events.some((e) => e.type === "assistant" && e.text === "All done!"));

    // Pre-aborted AbortSignal returns exitReason: "aborted"
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await runFreehandLoop({
      sessionDir,
      cwd: sessionDir,
      provider: "openai",
      prompt: "never run",
      signal: ac.signal,
      fetchImpl: fetchMock,
      env: { OPENAI_API_KEY: "test-key" },
    });
    assert.equal(abortedRes.exitReason, "aborted");
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

// 9. Non-TTY `crewbus` with no args prints USAGE and exits 0
{
  const res = spawnSync(process.execPath, [crewbusBin], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  assert.equal(res.status, 0);
  assert.ok(res.stdout.includes("crewbus repl | chat"));
}

// 10. getReadyHarnessNames handles detectHarnessBinaries() array shape
{
  const names = getReadyHarnessNames([
    { driver: "claude", binary: "claude", found: true },
    { driver: "codex", binary: "codex", found: false },
    { driver: "opencode", binary: "opencode", found: true },
  ]);
  assert.deepEqual(names, ["claude", "opencode"]);
}

// 11. leg_rollover event emits archivePath pointing to leg-1.json
{
  const sessionDir = makeTmpDir("cb-repl-leg-");
  try {
    const events = [];
    let callCount = 0;
    const fetchMock = async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            choices: [{
              message: {
                role: "assistant",
                content: "",
                tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo hi" }) } }],
              },
            }],
            usage: { prompt_tokens: 900, completion_tokens: 10 },
          }),
        };
      }
      return {
        ok: true,
        text: async () => JSON.stringify({
          choices: [{ message: { role: "assistant", content: "rolled" } }],
          usage: { prompt_tokens: 50, completion_tokens: 5 },
        }),
      };
    };
    const res = await runFreehandLoop({
      sessionDir,
      cwd: sessionDir,
      provider: "openai",
      freehandMode: "assist",
      contextWindow: 1000,
      legThreshold: 0.85,
      prompt: "test rollover",
      fetchImpl: fetchMock,
      env: { OPENAI_API_KEY: "test-key" },
      onEvent: (e) => events.push(e),
    });
    assert.equal(res.exitReason, "completed");
    const legEvt = events.find((e) => e.type === "leg_rollover");
    assert.ok(legEvt, "expected leg_rollover event");
    assert.equal(legEvt.fromLeg, 1);
    assert.equal(legEvt.toLeg, 2);
    assert.ok(legEvt.archivePath && legEvt.archivePath.endsWith("leg-1.json"), `bad archivePath: ${legEvt.archivePath}`);
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

// 12. /key inside runRepl consumes secret via askLine and does NOT execute it as a prompt
{
  const sessionDir = makeTmpDir("cb-repl-key-");
  try {
    const input = new PassThrough();
    const chunks = [];
    const output = new PassThrough();
    output.on("data", (c) => chunks.push(c));
    const replPromise = runRepl({
      cwd: sessionDir,
      args: ["--session", sessionDir, "--provider", "openai"],
      crewbusEntry: crewbusBin,
      findBoardUpward: () => null,
      input,
      output,
      env: {},
    });
    input.write("/key\n");
    input.write("sk-secret-not-a-prompt\n");
    input.write("n\n");
    input.write("/exit\n");
    input.end();
    const res = await replPromise;
    assert.equal(res.exitCode, 0);
    const outStr = Buffer.concat(chunks).toString("utf8");
    assert.ok(outStr.includes("Loaded OPENAI_API_KEY into session memory only."));
    assert.ok(!outStr.includes('Unknown command "sk-secret-not-a-prompt"'));
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

console.log("crewbus.repl: all checks passed");
