import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  FREEHAND_SYSTEM_PROMPT,
  Meter,
  OUTPUT_SPILL_LIMIT,
  RecoveryHintTracker,
  TranscriptManager,
  archiveRelayLeg,
  buildSafeBashEnv,
  buildSystemPrompt,
  buildToolList,
  clampTimeoutS,
  computeSpillLimit,
  executeGuidedTool,
  resolveProviderCredentials,
  runBashTool,
  runFreehandLoop,
} from "../bin/lib/freehand.js";
import {
  cbCtx,
  cbFind,
  cbPatch,
  cbRead,
  installHelperShims,
} from "../bin/lib/freehand-helpers.js";
import {
  KNOWN_HARNESS_DRIVERS,
  buildRespawnTarget,
  buildSpawnPrompt,
  buildSpawnTarget,
  workerStatus,
} from "../bin/lib/spawn.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "crewbus-freehand-test-"));

function cleanup() {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

try {
  // 1. Registry & prompt-mode minimal
  assert.ok(KNOWN_HARNESS_DRIVERS.includes("freehand"), "freehand must be in KNOWN_HARNESS_DRIVERS");
  const minimal = buildSpawnPrompt({
    name: "w1",
    workerAuto: "lead",
    subject: "Fix bug",
    body: "Please fix issue 42.",
    replyId: "m-1",
    cwd: "/repo",
    root: "/board",
    promptMode: "minimal",
  });
  assert.ok(minimal.includes("w1"), "minimal prompt includes agent name");
  assert.ok(minimal.includes("crewbus meter --from w1"), "minimal prompt points to meter");
  assert.ok(!minimal.includes("Protocol:"), "minimal prompt omits prescriptive workflow prose");

  // 2. buildSpawnTarget & buildRespawnTarget for freehand
  const target = buildSpawnTarget({
    harness: "freehand",
    cwd: "/repo",
    root: "/board",
    name: "w1",
    promptPath: "/board/brief.txt",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    maxTurns: 12,
  });
  assert.equal(target.shell, false);
  assert.ok(target.args.some((a) => a.endsWith("freehand.js")));
  assert.ok(target.args.includes("--provider"));
  assert.ok(target.args.includes("anthropic"));
  assert.ok(target.env.FREEHAND_SESSION.endsWith(path.join("worker-sessions", "w1", "freehand")));

  const resumed = buildRespawnTarget({
    harness: "freehand",
    cwd: "/repo",
    root: "/board",
    name: "w1",
    promptPath: "/board/catchup.txt",
    sessionId: "sess-1",
  });
  assert.ok(resumed.args.includes("--resume"));

  // 3. System prompt is compact & session-independent
  assert.ok(FREEHAND_SYSTEM_PROMPT.includes("$FREEHAND_SESSION/transcript.json"));
  assert.ok(FREEHAND_SYSTEM_PROMPT.length < 2500);

  // 4. clampTimeoutS & credential scrubbing
  assert.equal(clampTimeoutS(undefined), 120);
  assert.equal(clampTimeoutS(0), 1);
  assert.equal(clampTimeoutS(999999), 86400);
  const safeEnv = buildSafeBashEnv({
    PATH: process.env.PATH,
    OPENAI_API_KEY: "sk-secret",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    CUSTOM_KEY: "secret-custom",
  }, ["CUSTOM_KEY"]);
  assert.equal(safeEnv.OPENAI_API_KEY, undefined);
  assert.equal(safeEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(safeEnv.CUSTOM_KEY, undefined);

  // 5. Host-pinned credential forwarding
  assert.throws(() => resolveProviderCredentials({
    provider: "openai",
    apiBase: "https://untrusted.example.com",
    env: { OPENAI_API_KEY: "sk-secret" },
  }), /refusing to forward/);

  // 6. TranscriptManager hash reload, invalid JSON, and rollback
  const sessDir = path.join(tmpRoot, "session");
  fs.mkdirSync(sessDir, { recursive: true });
  const tm = new TranscriptManager(sessDir, [{ role: "user", content: "hi" }]);
  tm.save();
  tm.markAccepted();

  // Valid external edit preserves current-turn appends
  fs.writeFileSync(tm.transcriptPath, JSON.stringify([{ role: "user", content: "edited" }]), "utf8");
  const reloadOk = tm.checkReload([{ role: "assistant", content: "turn-append" }]);
  assert.equal(reloadOk.reloaded, true);
  assert.equal(tm.messages.length, 2);
  assert.equal(tm.messages[0].content, "edited");
  assert.equal(tm.messages[1].content, "turn-append");
  assert.ok(reloadOk.note.includes("loaded your edited transcript.json"));

  // Invalid JSON is rejected with note
  fs.writeFileSync(tm.transcriptPath, "{not valid json", "utf8");
  const reloadBad = tm.checkReload([]);
  assert.equal(reloadBad.reloaded, false);
  assert.ok(reloadBad.note.includes("ignored invalid transcript.json"));

  // Rollback restores last accepted snapshot
  const rolledLen = tm.rollback();
  assert.equal(rolledLen, 1);
  assert.equal(tm.messages[0].content, "hi");

  // 7. bash tool overflow spill + middle truncation
  const spillDir = path.join(tmpRoot, "spill");
  const spillRes = await runBashTool({
    command: `node -e "process.stdout.write('A'.repeat(${OUTPUT_SPILL_LIMIT + 5000}))"`,
    timeout_s: 10,
    cwd: tmpRoot,
    sessionDir: spillDir,
    callId: "call_spill_1",
  });
  assert.equal(spillRes.exitCode, 0);
  assert.ok(spillRes.overflowPath && fs.existsSync(spillRes.overflowPath));
  assert.ok(spillRes.output.includes("chars omitted"));
  assert.ok(spillRes.output.includes(spillRes.overflowPath));

  // 8. bash tool timeout kills process group
  const timeoutRes = await runBashTool({
    command: "sleep 10",
    timeout_s: 1,
    cwd: tmpRoot,
    sessionDir: spillDir,
    callId: "call_timeout_1",
  });
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(timeoutRes.exitCode, 124);

  // 9. Meter formatting + persistence + crewbus meter --json
  const meter = new Meter(sessDir);
  meter.recordTurn({ inputTokens: 100, cachedTokens: 20, outputTokens: 30, costUsd: 0.0012 });
  assert.ok(meter.formatFooter().includes("[harness] turn 1 | context 100 tokens | total in 100 (cached 20) out 30 | $0.0012"));
  assert.ok(fs.existsSync(meter.meterPath));

  const boardRoot = path.join(tmpRoot, "board");
  const agentsDir = path.join(boardRoot, "agents");
  const logsDir = path.join(boardRoot, "logs");
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(path.join(boardRoot, "messages"), { recursive: true });
  fs.writeFileSync(path.join(boardRoot, "board.json"), JSON.stringify({ version: 2, createdAt: new Date().toISOString() }), "utf8");
  fs.writeFileSync(path.join(agentsDir, "alpha.json"), JSON.stringify({
    name: "alpha",
    spawnedAt: new Date(Date.now() - 60000).toISOString(),
  }), "utf8");
  fs.writeFileSync(path.join(logsDir, "alpha-001.log"), "x".repeat(400), "utf8");
  const stUnbudgeted = workerStatus({ root: boardRoot, agents: agentsDir }, "alpha", 0);
  assert.equal(stUnbudgeted.budget, null);
  assert.equal(stUnbudgeted.meter.source, "estimated");
  assert.equal(stUnbudgeted.meter.tokensEst, 100);

  const betaMeterDir = path.join(boardRoot, "worker-sessions", "beta", "freehand");
  fs.mkdirSync(betaMeterDir, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, "beta.json"), JSON.stringify({
    name: "beta",
    spawnedHarness: "freehand",
  }), "utf8");
  fs.writeFileSync(path.join(betaMeterDir, "meter.json"), JSON.stringify({
    turn: 3, contextTokens: 500, inputTokens: 1200, cachedTokens: 400, outputTokens: 200, costUsd: 0.015, elapsedMin: 1.5,
  }), "utf8");
  const cliBin = path.resolve("bin/crewbus.js");
  const cliRes = spawnSync(process.execPath, [cliBin, "meter", "--board", boardRoot, "--from", "beta", "--json"], { encoding: "utf8" });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const cliJson = JSON.parse(cliRes.stdout);
  assert.equal(cliJson.meter.source, "freehand");
  assert.equal(cliJson.meter.turn, 3);

  // 10. Mock HTTP server E2E: tool call -> clean exit on no-tool-call
  let reqCount = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      reqCount += 1;
      res.writeHead(200, { "content-type": "application/json" });
      if (reqCount === 1) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [{
                id: "call_e2e_1",
                type: "function",
                function: { name: "bash", arguments: JSON.stringify({ command: "echo hello-freehand", timeout_s: 5 }) },
              }],
            },
          }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        }));
      } else {
        res.end(JSON.stringify({
          choices: [{
            message: { role: "assistant", content: "All done." },
          }],
          usage: { prompt_tokens: 80, completion_tokens: 5 },
        }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const e2eDir = path.join(tmpRoot, "e2e");
    const e2eRes = await runFreehandLoop({
      sessionDir: e2eDir,
      cwd: tmpRoot,
      provider: "openai",
      apiBase: `http://127.0.0.1:${port}`,
      apiKeyEnv: "TEST_FREEHAND_KEY",
      model: "mock-model",
      prompt: "Say hello",
      env: { ...process.env, TEST_FREEHAND_KEY: "test-key" },
    });
    assert.equal(e2eRes.exitReason, "completed");
    assert.equal(e2eRes.meter.turn, 2);
    assert.ok(fs.existsSync(e2eRes.transcriptPath));
  } finally {
    server.close();
  }

  // 11. System prompt & tool list per mode
  assert.equal(buildSystemPrompt("pure"), FREEHAND_SYSTEM_PROMPT);
  assert.ok(buildSystemPrompt("assist").includes("cb-read"));
  assert.equal(buildToolList("pure").length, 1);
  assert.equal(buildToolList("assist").length, 1);
  assert.equal(buildToolList("guided").length, 4);

  // 12. Window-proportional spill limit
  assert.equal(computeSpillLimit(32000, "pure"), OUTPUT_SPILL_LIMIT);
  assert.equal(computeSpillLimit(32000, "assist"), 19200);
  assert.equal(computeSpillLimit(4000, "assist"), 4000);

  // 13. freehand-helpers: cbRead, cbPatch (exact, ambiguous, fuzzy miss), cbFind
  const helperDir = path.join(tmpRoot, "helpers");
  fs.mkdirSync(helperDir, { recursive: true });
  const sampleFile = path.join(helperDir, "app.js");
  fs.writeFileSync(sampleFile, "line1\n  const x = 1;\nline3\n  const x = 1;\n", "utf8");
  const readRes = cbRead({ file: "app.js", start: 1, end: 2, cwd: helperDir });
  assert.equal(readRes.ok, true);
  assert.ok(readRes.output.includes("1: line1"));
  assert.ok(readRes.output.includes("2:   const x = 1;"));

  const ambRes = cbPatch({ file: "app.js", oldText: "const x = 1;", newText: "const x = 2;", cwd: helperDir });
  assert.equal(ambRes.ok, false);
  assert.ok(ambRes.output.includes("ambiguous"));

  const missRes = cbPatch({ file: "app.js", oldText: "const x = 1;\nline3\nNOPE", newText: "y", cwd: helperDir });
  assert.equal(missRes.ok, false);
  assert.ok(missRes.output.includes("Nearest match around lines"));

  const okPatch = cbPatch({ file: "app.js", oldText: "line1\n  const x = 1;", newText: "line1\n  const x = 9;", cwd: helperDir });
  assert.equal(okPatch.ok, true);

  const findRes = cbFind({ pattern: "const x = 9", dir: ".", glob: "*.js", cwd: helperDir });
  assert.equal(findRes.ok, true);
  assert.equal(findRes.hits, 1);

  // 14. cbCtx invariant-safe prune & shrink-outputs
  const ctxPath = path.join(helperDir, "transcript.json");
  fs.writeFileSync(ctxPath, JSON.stringify([
    { role: "user", content: "start" },
    { role: "assistant", content: null, tool_calls: [{ id: "tc1", type: "function", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "tc1", content: "Z".repeat(3000) },
  ]), "utf8");
  const stats = cbCtx({ transcriptPath: ctxPath, action: "stats" });
  assert.equal(stats.count, 3);
  const shrunk = cbCtx({ transcriptPath: ctxPath, action: "shrink-outputs", arg: "500" });
  assert.equal(shrunk.shrunk, 1);
  const pruned = cbCtx({ transcriptPath: ctxPath, action: "prune", arg: "2-2" });
  assert.equal(pruned.ok, true);
  // Pruning the assistant tool_calls message must also drop the orphaned tool message
  const afterPrune = JSON.parse(fs.readFileSync(ctxPath, "utf8"));
  assert.equal(afterPrune.length, 1);
  assert.equal(afterPrune[0].role, "user");

  // 15. Executable shim installation
  const shimDir = installHelperShims(path.join(tmpRoot, "shim-sess"));
  assert.ok(fs.existsSync(path.join(shimDir, "cb-read")));
  assert.ok(fs.existsSync(path.join(shimDir, "cb-patch")));
  assert.ok(fs.existsSync(path.join(shimDir, "cb-find")));
  assert.ok(fs.existsSync(path.join(shimDir, "cb-ctx")));

  // 16. RecoveryHintTracker one-shot hints & reset
  const tracker = new RecoveryHintTracker();
  assert.equal(tracker.recordCommand("false", 1), null);
  assert.equal(tracker.recordCommand("false", 1), null);
  assert.ok(tracker.recordCommand("false", 1).includes("failed 3x"));
  assert.equal(tracker.recordCommand("false", 1), null, "hint must fire only once per streak");
  assert.equal(tracker.recordCommand("true", 0), null);
  assert.equal(tracker.recordCommand("false", 1), null);

  assert.equal(tracker.recordMalformed(true), null);
  assert.ok(tracker.recordMalformed(true).includes("2 malformed calls"));
  assert.ok(tracker.checkContext(50000, 64000).includes("78%"));
  assert.equal(tracker.checkContext(51000, 64000), null);

  // 17. Relay leg archiving
  const legSess = path.join(tmpRoot, "leg-sess");
  const legInfo = archiveRelayLeg({
    sessionDir: legSess,
    legNumber: 1,
    transcriptMessages: [{ role: "user", content: "work" }],
    brief: "Fix parser",
    cwd: helperDir,
  });
  assert.ok(fs.existsSync(legInfo.legPath));
  assert.ok(legInfo.seedPrompt.includes("Leg 2"));
  assert.ok(legInfo.seedPrompt.includes("Fix parser"));

  // 18. Guided tool argument validation
  const badRead = executeGuidedTool("read_file", {}, helperDir);
  assert.equal(badRead.ok, false);
  assert.ok(badRead.output.includes("invalid read_file args"));

  // 19. --verify-cmd stop gate (fails -> retry -> verify_failed)
  let verifyTurn = 0;
  const verifyFetch = async () => {
    verifyTurn += 1;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { role: "assistant", content: "Done!" } }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      }),
    };
  };
  const vRes = await runFreehandLoop({
    sessionDir: path.join(tmpRoot, "verify-sess"),
    cwd: tmpRoot,
    provider: "openai",
    apiKeyEnv: "TEST_FREEHAND_KEY",
    model: "mock-model",
    prompt: "Do work",
    freehandMode: "assist",
    verifyCmd: "exit 1",
    maxVerifyRetries: 1,
    fetchImpl: verifyFetch,
    env: { ...process.env, TEST_FREEHAND_KEY: "test-key" },
  });
  assert.equal(vRes.exitReason, "verify_failed");
  assert.equal(vRes.meter.verifyAttempts, 2);

  console.log("crewbus.freehand: all checks passed");
} finally {
  cleanup();
}
