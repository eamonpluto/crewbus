import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../bin/crewbus.js", import.meta.url));
const HOOK = fileURLToPath(new URL("../bin/crewbus-hook.js", import.meta.url));
const MCP = fileURLToPath(new URL("../bin/crewbus-mcp.js", import.meta.url));
// Test env hygiene: strip operator identity leaks (CREWBUS_TOKEN/AGENT) so
// fresh tmp-board identities always mint their own tokens.
delete process.env.CREWBUS_TOKEN;
delete process.env.CREWBUS_AGENT;

// Ensure an opencode harness runner is available on PATH for live spawn tests (CI safe)
const shimDir = path.join(os.tmpdir(), "cb-harness-shims-" + process.pid);
fs.mkdirSync(shimDir, { recursive: true });
const nodeBin = process.execPath;
if (process.platform === "win32") {
  fs.writeFileSync(path.join(shimDir, "opencode.cmd"), `@echo off\r\n"${nodeBin}" -e "setInterval(() => {}, 1000)"\r\n`);
} else {
  const shimPath = path.join(shimDir, "opencode");
  fs.writeFileSync(shimPath, `#!/bin/sh\nexec "${nodeBin}" -e 'setInterval(() => {}, 1000)'\n`);
  fs.chmodSync(shimPath, 0o755);
}
process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH || ""}`;
process.env.OPENCODE_EXE = "";
import { buildSpawnTarget, buildSpawnPrompt, buildCrewContext, buildRespawnTarget, buildRespawnBrief, applyClaudePermissionEnv, extractHarnessSessionId, isPidStale, readWorkerSession, syncWorkerSession, workerStatus, bootWorker, pidStartTime, parsePsEtime, probeOpencodeStorage, opencodeStorageStatus, parseOpencodeMajorVersion, resolveOpencodeMajorVersion, resolveOpencodeExe, resolveHarnessExe, parseModelList, modelForIndex, modelListErrors, parseReasoningList, reasoningForIndex, reasoningListErrors, reasoningTargetError, applyCursorReasoning, qwenSystemSettingsPath, qwenSystemDefaultsPath, qwenReasoningOverlayPath, writeQwenReasoningOverlay, deepSeekProjectOverlayPath, deepSeekModelOverlayPath, writeDeepSeekModelOverlay } from "../bin/lib/spawn.js";
import { mergeAgentDoc } from "../bin/lib/identity.js";
import { boardSnapshot } from "../bin/lib/web.js";
import { ensureBoard } from "../bin/lib/store.js";

let failures = 0;
const check = (label, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};
const TOK = {};
const tokKey = (env, who) => `${(env && env.CREWBUS_DIR) || ""}\n${who}`;
const run = (args, env, cwd) => {
  const merged = { ...env };
  const fi = args.indexOf("--from");
  const who = fi !== -1 && args[fi + 1] && !String(args[fi + 1]).startsWith("--") ? args[fi + 1] : null;
  const rootGuess = merged.CREWBUS_DIR || path.join(cwd || process.cwd(), ".crewbus");
  const key = who ? `${rootGuess}\n${who}` : null;
  if (who === "orchestrator" && !TOK[key]) {
    try {
      const tf = path.join(rootGuess, "logs", "orchestrator.token");
      if (fs.existsSync(tf)) TOK[key] = fs.readFileSync(tf, "utf8").trim();
    } catch {}
  }
  if (who && TOK[key] && !merged.CREWBUS_TOKEN) merged.CREWBUS_TOKEN = TOK[key];
  const out = execFileSync("node", [args[0] === "hook" ? HOOK : CLI, ...args.slice(1)], {
    env: merged,
    cwd: cwd || process.cwd(),
  }).toString();
  const m = out.match(/token (abt-[0-9a-f]+)/);
  if (m) {
    const tk = `${rootGuess}\n${args.includes("orchestrator") ? "orchestrator" : who || "orchestrator"}`;
    if (!TOK[tk]) TOK[tk] = m[1];
  }
  return out;
};

// ---------------------------------------------------------------- MCP server
const mcpBoard = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mcp-"));
const pkgVersion = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const mcpVersionOut = execFileSync("node", [MCP, "--version"]).toString().trim();
check("mcp: --version prints package version", mcpVersionOut === `crewbus-mcp ${pkgVersion}`);
const srv = spawn("node", [MCP], { env: { ...process.env, CREWBUS_DIR: mcpBoard }, stdio: ["pipe", "pipe", "inherit"] });
let mcpBuf = "";
const mcpPending = [];
srv.stdout.on("data", (d) => {
  mcpBuf += d.toString();
  let i;
  while ((i = mcpBuf.indexOf("\n")) !== -1) {
    const line = mcpBuf.slice(0, i).trim();
    mcpBuf = mcpBuf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const w = mcpPending.find((p) => p.id === msg.id);
    if (w) {
      mcpPending.splice(mcpPending.indexOf(w), 1);
      w.res(msg);
    }
  }
});
let mcpId = 1;
const mcpReq = (method, params) =>
  new Promise((res) => {
    const id = mcpId++;
    mcpPending.push({ id, res });
    srv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

const init1 = await mcpReq("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
check("mcp: initialize negotiates", init1.result.protocolVersion === "2024-11-05" && init1.result.serverInfo.name === "crewbus");
check("mcp: serverInfo.version matches package.json", init1.result.serverInfo.version === pkgVersion);
const init2 = await mcpReq("initialize", { protocolVersion: "9999-99-99" });
check("mcp: unknown version falls back", init2.result.protocolVersion === "2024-11-05");
const tools = await mcpReq("tools/list", {});
check(
  "mcp: 8 tools listed",
  JSON.stringify(tools.result.tools.map((t) => t.name).sort()) === JSON.stringify(["dm_ack", "dm_agents", "dm_channel_post", "dm_channel_tail", "dm_gather", "dm_inbox", "dm_register", "dm_send"])
);
const mcpReg = await mcpReq("tools/call", { name: "dm_register", arguments: { agent: "alice", session: "s1" } });
check("mcp: register ok + mints token", mcpReg.result.content[0].text.includes("registered alice") && /token abt-[0-9a-f]+/.test(mcpReg.result.content[0].text));
const aliceTok = mcpReg.result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1];
const bobTok = (await mcpReq("tools/call", { name: "dm_register", arguments: { agent: "bob" } })).result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1];
const nobodyTok = (await mcpReq("tools/call", { name: "dm_register", arguments: { agent: "nobody" } })).result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1];
const sent = await mcpReq("tools/call", { name: "dm_send", arguments: { from: "alice", to: "bob", body: "hi via mcp", token: aliceTok } });
check("mcp: send ok", /sent \S+ -> bob/.test(sent.result.content[0].text));
check("mcp: send with wrong token isError", (await mcpReq("tools/call", { name: "dm_send", arguments: { from: "alice", to: "bob", body: "forged", token: "abt-0" } })).result.isError === true);
check("mcp: inbox sees mail", (await mcpReq("tools/call", { name: "dm_inbox", arguments: { agent: "bob", token: bobTok } })).result.content[0].text.includes("hi via mcp"));
check("mcp: empty inbox", (await mcpReq("tools/call", { name: "dm_inbox", arguments: { agent: "nobody", token: nobodyTok } })).result.content[0].text.includes("no messages"));
check("mcp: agents lists alice", (await mcpReq("tools/call", { name: "dm_agents", arguments: {} })).result.content[0].text.includes("alice"));
check("mcp: inbox heartbeats (bob active)", (await mcpReq("tools/call", { name: "dm_agents", arguments: { active: true } })).result.content[0].text.includes("bob"));
const mcpAck = await mcpReq("tools/call", { name: "dm_ack", arguments: { agent: "bob", all: true, token: bobTok } });
check("mcp: ack works", mcpAck.result.content[0].text.includes("acked"));
const mcpUnacked = await mcpReq("tools/call", { name: "dm_inbox", arguments: { agent: "bob", unacked: true, token: bobTok } });
check("mcp: unacked hides acked", mcpUnacked.result.content[0].text.includes("no messages"));
// mcp artifact + verifier hook (§4.2 item 5)
const mcpArt = await mcpReq("tools/call", { name: "dm_send", arguments: { from: "alice", to: "bob", body: "mcp artifact mail", artifact: "out/mcp.json", token: aliceTok } });
check("mcp: send with artifact ok", /sent \S+ -> bob/.test(mcpArt.result.content[0].text));
const mcpArtId = mcpArt.result.content[0].text.match(/sent (\S+) -> bob/)[1];
check("mcp: artifact shown in inbox", (await mcpReq("tools/call", { name: "dm_inbox", arguments: { agent: "bob", token: bobTok } })).result.content[0].text.includes("artifact: out/mcp.json"));
const mcpVer = await mcpReq("tools/call", { name: "dm_ack", arguments: { agent: "bob", id: mcpArtId, verify: "node -e process.exit(0)", token: bobTok } });
check("mcp: dm_ack verify acks on exit 0", mcpVer.result.content[0].text.includes("acked+verified"));
const mcpArt2 = await mcpReq("tools/call", { name: "dm_send", arguments: { from: "alice", to: "bob", body: "mcp artifact mail 2", token: aliceTok } });
const mcpArtId2 = mcpArt2.result.content[0].text.match(/sent (\S+) -> bob/)[1];
const mcpBad = await mcpReq("tools/call", { name: "dm_ack", arguments: { agent: "bob", id: mcpArtId2, verify: "node -e process.exit(3)", token: bobTok } });
check("mcp: dm_ack verify fails on non-zero exit", mcpBad.result.isError === true);
check("mcp: unknown tool isError", (await mcpReq("tools/call", { name: "nope", arguments: {} })).result.isError === true);
check("mcp: missing body isError", (await mcpReq("tools/call", { name: "dm_send", arguments: { from: "a", to: "b" } })).result.isError === true);
check("mcp: unknown method -32601", (await mcpReq("bogus/method", {})).error.code === -32601);
check("mcp: ping", JSON.stringify((await mcpReq("ping", {})).result) === "{}");
srv.kill();
fs.rmSync(mcpBoard, { recursive: true, force: true });

// mcp walk-up: server started in a subdirectory still uses the project board
// (realpath: os.tmpdir() is a symlink on macOS, and the server echoes the
// canonical path it resolved via process.cwd()).
const mcpWalk = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cb-mcpwalk-")));
fs.mkdirSync(path.join(mcpWalk, ".crewbus", "dm"), { recursive: true });
fs.writeFileSync(path.join(mcpWalk, ".crewbus", "board.json"), JSON.stringify({ name: "board", version: 2 }) + "\n");
const mcpDeep = path.join(mcpWalk, "sub");
fs.mkdirSync(mcpDeep, { recursive: true });
const srv2Env = { ...process.env };
delete srv2Env.CREWBUS_DIR;
const srv2 = spawn("node", [MCP], { env: srv2Env, cwd: mcpDeep, stdio: ["pipe", "pipe", "inherit"] });
let buf2 = "";
const pend2 = [];
srv2.stdout.on("data", (d) => {
  buf2 += d.toString();
  let i;
  while ((i = buf2.indexOf("\n")) !== -1) {
    const line = buf2.slice(0, i).trim();
    buf2 = buf2.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const w = pend2.find((p) => p.id === msg.id);
    if (w) {
      pend2.splice(pend2.indexOf(w), 1);
      w.res(msg);
    }
  }
});
let id2 = 1;
const req2 = (method, params) =>
  new Promise((res) => {
    const id = id2++;
    pend2.push({ id, res });
    srv2.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
await req2("initialize", { protocolVersion: "2024-11-05" });
const wsend = await req2("tools/call", { name: "dm_send", arguments: { from: "w1", to: "w2", body: "deep mail" } });
check("mcp: subdir send echoes project board", wsend.result.content[0].text.includes(`[board ${path.join(mcpWalk, ".crewbus")}]`));
check("mcp: subdir send lands on project board", fs.existsSync(path.join(mcpWalk, ".crewbus", "dm", "w2")) && !fs.existsSync(path.join(mcpDeep, ".crewbus")));
// mcp board override: explicit absolute path wins over cwd
const mcpOver = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mcpover-"));
const overSend = await req2("tools/call", { name: "dm_send", arguments: { from: "o1", to: "o2", body: "override mail", board: path.join(mcpOver, "custom") } });
check("mcp: board override honored + echoed", overSend.result.content[0].text.includes(`[board ${path.join(mcpOver, "custom")}]`) && fs.existsSync(path.join(mcpOver, "custom", "dm", "o2")));
fs.rmSync(mcpOver, { recursive: true, force: true });
// mcp broadcast + subject threading on the project board
const bcRes = await req2("tools/call", { name: "dm_send", arguments: { from: "b1", to: "b2,b3", subject: "fanout subj", body: "fanout body" } });
check("mcp: broadcast reports count", bcRes.result.content[0].text.includes("sent 2 messages"));
const b2Tok = (await req2("tools/call", { name: "dm_register", arguments: { agent: "b2" } })).result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1];
const b3Tok = (await req2("tools/call", { name: "dm_register", arguments: { agent: "b3" } })).result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1];
const b2 = await req2("tools/call", { name: "dm_inbox", arguments: { agent: "b2", token: b2Tok } });
check("mcp: broadcast inbox shows subject", b2.result.content[0].text.includes("subj: fanout subj"));
const b3 = await req2("tools/call", { name: "dm_inbox", arguments: { agent: "b3", token: b3Tok } });
check("mcp: broadcast reaches every recipient", b3.result.content[0].text.includes("fanout body"));
// mcp groups + gather (group files planted directly; management is CLI-only)
fs.mkdirSync(path.join(mcpWalk, ".crewbus", "groups"), { recursive: true });
fs.writeFileSync(path.join(mcpWalk, ".crewbus", "groups", "mcp-team.json"), JSON.stringify({ name: "mcp-team", members: ["m1", "m2"], createdAt: new Date().toISOString() }));
const b1Tok = bcRes.result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1]; // minted by b1's first send above
const gRes = await req2("tools/call", { name: "dm_send", arguments: { from: "b1", to_group: "mcp-team", body: "group brief", token: b1Tok } });
check("mcp: to_group fans out", gRes.result.content[0].text.includes("sent 2 messages"));
const gBatch = gRes.result.content[0].text.match(/batch (batch-[0-9a-z-]+)/)[1];
const m1Tok = (await req2("tools/call", { name: "dm_register", arguments: { agent: "m1" } })).result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1];
check("mcp: group member got brief", (await req2("tools/call", { name: "dm_inbox", arguments: { agent: "m1", token: m1Tok } })).result.content[0].text.includes("group brief"));
const gth = await req2("tools/call", { name: "dm_gather", arguments: { batch: gBatch } });
check("mcp: gather reduces batch", gth.result.content[0].text.includes("group brief") && gth.result.content[0].text.includes("2 brief(s)"));
let gUnknown = false;
try {
  const r = await req2("tools/call", { name: "dm_send", arguments: { from: "b1", to_group: "nope", body: "x", token: b1Tok } });
  gUnknown = r.result.isError === true;
} catch {
  gUnknown = true;
}
check("mcp: to_group unknown refused", gUnknown);
// mcp read with no board: loud error, plants nothing
const missBoard = path.join(os.tmpdir(), "cb-mcpmiss-" + Date.now());
const missRes = await req2("tools/call", { name: "dm_inbox", arguments: { agent: "ghost", board: missBoard } });
check("mcp: inbox with no board isError", missRes.result.isError === true && missRes.result.content[0].text.includes("no board"));
check("mcp: read planted no board", !fs.existsSync(missBoard));
srv2.kill();
await new Promise((res) => {
  const t = setTimeout(res, 5000);
  srv2.on("exit", () => {
    clearTimeout(t);
    res();
  });
});
fs.rmSync(mcpWalk, { recursive: true, force: true });

// dm-send tool: walk-up + board echo (stub @opencode-ai/plugin SDK)
const toolDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-tool-"));
const stubDir = path.join(toolDir, "node_modules", "@opencode-ai", "plugin");
fs.mkdirSync(stubDir, { recursive: true });
fs.writeFileSync(path.join(toolDir, "package.json"), JSON.stringify({ type: "module" }));
fs.writeFileSync(path.join(stubDir, "package.json"), JSON.stringify({ type: "module", main: "index.js" }));
fs.writeFileSync(
  path.join(stubDir, "index.js"),
  "const s = () => ({ describe: () => s(), optional: () => s() });\nexport function tool(def) { return def; }\ntool.schema = { string: s, number: s, boolean: s };\n"
);
const toolSrcPath = fileURLToPath(new URL("../opencode/tools/dm-send.js", import.meta.url));
const toolDest = path.join(toolDir, "dm-send.js");
fs.copyFileSync(toolSrcPath, toolDest);
const toolMod = await import(pathToFileURL(toolDest).href);
const toolProj = fs.mkdtempSync(path.join(os.tmpdir(), "cb-toolproj-"));
fs.mkdirSync(path.join(toolProj, ".crewbus", "dm"), { recursive: true });
fs.writeFileSync(path.join(toolProj, ".crewbus", "board.json"), JSON.stringify({ name: "board", version: 2 }) + "\n");
const toolSub = path.join(toolProj, "sub");
fs.mkdirSync(toolSub, { recursive: true });
const toolOut = await toolMod.default.execute(
  { from: "t1", to: "t2", body: "tool deep mail" },
  { sessionID: "ses_t", worktree: toolSub, directory: toolSub }
);
check("tool: echoes project board", toolOut.includes(`[board ${path.join(toolProj, ".crewbus")}]`));
check("tool: first send mints token", /token abt-[0-9a-f]+/.test(toolOut));
const t1Tok = toolOut.match(/token (abt-[0-9a-f]+)/)[1];
check("tool: subdir send lands on project board", fs.existsSync(path.join(toolProj, ".crewbus", "dm", "t2")));
const toolAgent = JSON.parse(fs.readFileSync(path.join(toolProj, ".crewbus", "agents", "t1.json"), "utf8"));
check("tool: sender session captured", toolAgent.sessionId === "ses_t");
const toolOver = await toolMod.default.execute(
  { from: "t1", to: "t9", body: "override mail", board: path.join(toolProj, "custom"), token: t1Tok },
  { sessionID: "ses_t", worktree: toolSub, directory: toolSub }
);
check("tool: board override honored + echoed", toolOver.includes(`[board ${path.join(toolProj, "custom")}]`) && fs.existsSync(path.join(toolProj, "custom", "dm", "t9")));
// tool broadcast: one copy each, shared batch + subject
const toolBc = await toolMod.default.execute(
  { from: "t1", to: "t3,t4", subject: "brief: x", body: "fanout", token: t1Tok },
  { sessionID: "ses_t", worktree: toolSub, directory: toolSub }
);
check("tool: broadcast reports count", toolBc.includes("sent 2 messages"));
const readFirst = (dir) => {
  const fs0 = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  return JSON.parse(fs.readFileSync(path.join(dir, fs0[0]), "utf8"));
};
const t3msg = readFirst(path.join(toolProj, ".crewbus", "dm", "t3"));
const t4msg = readFirst(path.join(toolProj, ".crewbus", "dm", "t4"));
check(
  "tool: broadcast shared batch + subject, unique ids",
  !!t3msg.batch && t3msg.batch === t4msg.batch && t3msg.subject === "brief: x" && t3msg.id !== t4msg.id
);
// tool to_group: group file + to_group arg fans out (token from first send)
fs.mkdirSync(path.join(toolProj, ".crewbus", "groups"), { recursive: true });
fs.writeFileSync(path.join(toolProj, ".crewbus", "groups", "tg.json"), JSON.stringify({ name: "tg", members: ["t5", "t6"] }));
const toolGrp = await toolMod.default.execute(
  { from: "t1", to_group: "tg", body: "group brief", token: t1Tok },
  { sessionID: "ses_t", worktree: toolSub, directory: toolSub }
);
  check("tool: to_group fans out", toolGrp.includes("sent 2 messages") && fs.existsSync(path.join(toolProj, ".crewbus", "dm", "t5")));
  // tool upsert merges, never enumerates: a spawned worker reporting through
  // the tool must keep its spawn bookkeeping + role (regression: pid/role wipe).
  // Realistic shape: spawn created the doc (pid, no token yet); first tool
  // send mints the token (ensureSender path), the upsert below must merge.
  fs.writeFileSync(
    path.join(toolProj, ".crewbus", "agents", "tw.json"),
    JSON.stringify({ name: "tw", firstSeen: "2026-01-01T00:00:00.000Z", lastSeen: "2026-01-01T00:00:00.000Z", spawnedPid: 4242, spawnedBy: "tlead", briefId: "b-1", role: "worker", spawnedLifetime: "persistent" })
  );
  const toolW = await toolMod.default.execute(
    { from: "tw", to: "tlead", body: "worker report" },
    { sessionID: "ses_w", worktree: toolSub, directory: toolSub }
  );
  check("tool: spawned worker first send mints", /token abt-[0-9a-f]+/.test(toolW));
  const twDoc = JSON.parse(fs.readFileSync(path.join(toolProj, ".crewbus", "agents", "tw.json"), "utf8"));
  check("tool: upsert keeps spawn bookkeeping", twDoc.spawnedPid === 4242 && twDoc.spawnedBy === "tlead" && twDoc.briefId === "b-1" && twDoc.spawnedLifetime === "persistent");
  check("tool: upsert keeps role (no silent lead promotion)", twDoc.role === "worker");
  check("tool: upsert refreshes session + lastSeen", twDoc.sessionId === "ses_w" && twDoc.lastSeen !== "2026-01-01T00:00:00.000Z");

// import-safe fallback (opencode v2 ships no @opencode-ai/plugin): load a copy
// in a temp dir with no node_modules and verify the plain JSON schema export
const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-tool-bare-"));
fs.writeFileSync(path.join(bareDir, "package.json"), JSON.stringify({ type: "module" }));
fs.copyFileSync(toolSrcPath, path.join(bareDir, "dm-send.js"));
const bareMod = await import(pathToFileURL(path.join(bareDir, "dm-send.js")).href);
check("tool v2: import-safe without @opencode-ai/plugin", !!bareMod.default && typeof bareMod.default.execute === "function" && typeof bareMod.default.description === "string");
check(
  "tool v2: exports plain JSON inputSchema",
  !!bareMod.inputSchema &&
    bareMod.inputSchema.type === "object" &&
    bareMod.inputSchema.additionalProperties === false &&
    ["from", "to", "body"].every((k) => bareMod.inputSchema.required.includes(k)) &&
    !bareMod.inputSchema.required.includes("subject") &&
    bareMod.inputSchema.properties.from.type === "string" &&
    typeof bareMod.inputSchema.properties.from.description === "string"
);
check(
  "tool v1 fallback: args keep describe/optional metadata",
  !!bareMod.default.args &&
    bareMod.default.args.subject &&
    bareMod.default.args.subject.isOptional === true &&
    typeof bareMod.default.args.subject.description === "string" &&
    bareMod.default.args.body &&
    bareMod.default.args.body.isOptional !== true
);
fs.rmSync(bareDir, { recursive: true, force: true });
fs.rmSync(toolDir, { recursive: true, force: true });
fs.rmSync(toolProj, { recursive: true, force: true });

// ------------------------------------------------------- hook helper (poll)
const hookBoard = fs.mkdtempSync(path.join(os.tmpdir(), "cb-hook-"));
const henv = { ...process.env, CREWBUS_DIR: hookBoard };
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "hook mail one"], henv);
const started = run(["hook", "session-start", "--from", "bob"], henv);
check("hook: session-start registers + backlog", started.includes("registered bob") && started.includes("hook mail one"));
check("hook: first poll silent (cursor drained)", run(["hook", "poll", "--from", "bob", "--style", "grok"], henv).trim() === "");
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "deepseek start mail"], henv);
const dsStart = JSON.parse(run(["hook", "session-start", "--from", "bob", "--style", "deepseek"], henv));
check("hook: deepseek SessionStart JSON additionalContext", dsStart.hookSpecificOutput && dsStart.hookSpecificOutput.hookEventName === "SessionStart" && dsStart.hookSpecificOutput.additionalContext.includes("deepseek start mail") && dsStart.hookSpecificOutput.additionalContext.includes("registered bob"));
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "hook mail two"], henv);
for (const [style, want] of [
  ["grok", '"decision":"block"'],
  ["claude", '"decision":"block"'],
  ["codex", '"decision":"block"'],
  ["antigravity-stop", '"decision":"continue"'],
  ["qwen", '"decision":"block"'],
  ["deepseek", '"decision":"block"'],
]) {
  run(["cli", "send", "--from", "alice", "--to", "bob", "--body", `mail for ${style}`], henv);
  const out = run(["hook", "poll", "--from", "bob", "--style", style], henv);
  const parsed = JSON.parse(out);
  check(`hook: poll --style ${style} envelope`, out.includes(want) && JSON.stringify(parsed).includes(`mail for ${style}`));
}
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "pre-invocation mail"], henv);
const pre = JSON.parse(run(["hook", "poll", "--from", "bob", "--style", "antigravity-pre"], henv));
check("hook: antigravity-pre injectSteps systemMessage", Array.isArray(pre.injectSteps) && pre.injectSteps[0].systemMessage.systemMessage.includes("pre-invocation mail") && pre.injectSteps[0].ephemeralMessage === undefined);
check("hook: poll silent when no mail", run(["hook", "poll", "--from", "bob", "--style", "grok"], henv).trim() === "");
check("hook: poll heartbeats presence", Date.parse(JSON.parse(fs.readFileSync(path.join(hookBoard, "agents", "bob.json"), "utf8")).lastSeen) > Date.now() - 60000);
// hook surfaces subject threading lines
run(["cli", "send", "--from", "alice", "--to", "bob", "--subject", "mission line", "--body", "subject mail"], henv);
check("hook: poll shows subject", run(["hook", "poll", "--from", "bob", "--style", "grok"], henv).includes("subj: mission line"));
let badStyle = false;
try {
  run(["hook", "poll", "--from", "bob", "--style", "nope"], henv);
} catch {
  badStyle = true;
}
check("hook: bad style rejected", badStyle);

// batch cap: 7 fresh DMs -> first poll delivers 5, cursor at 5th, rest follows
for (let i = 1; i <= 7; i++) run(["cli", "send", "--from", "alice", "--to", "bob", "--body", `batch mail ${i}`], henv);
const batch1 = JSON.parse(run(["hook", "poll", "--from", "bob", "--style", "grok"], henv));
check("hook: batch capped at 5", (batch1.reason.match(/batch mail/g) || []).length === 5 && batch1.reason.includes("more waiting"));
const batch2 = JSON.parse(run(["hook", "poll", "--from", "bob", "--style", "grok"], henv));
check("hook: remainder follows next poll", (batch2.reason.match(/batch mail/g) || []).length === 2 && batch2.reason.includes("batch mail 7"));
check("hook: quiet after drain", run(["hook", "poll", "--from", "bob", "--style", "grok"], henv).trim() === "");

// wait: long-poll exit contract (Claude Code asyncRewake — exit 2 wakes,
// stderr carries the DMs, exit 0 is silent)
const runWait = (args, env) => {
  try {
    const out = execFileSync("node", [HOOK, ...args], { env });
    return { status: 0, stdout: out.toString(), stderr: "" };
  } catch (e) {
    return { status: e.status, stdout: (e.stdout || "").toString(), stderr: (e.stderr || "").toString() };
  }
};
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "wait mail one"], henv);
const w1 = runWait(["wait", "--from", "bob", "--timeout", "5", "--interval", "1"], henv);
check("hook: wait exits 2 with mail on stderr", w1.status === 2 && w1.stderr.includes("wait mail one") && !w1.stdout.includes("wait mail one"));
check("hook: poll silent after wait delivery", run(["hook", "poll", "--from", "bob", "--style", "grok"], henv).trim() === "");
const w2 = runWait(["wait", "--from", "bob", "--timeout", "1", "--interval", "1"], henv);
check("hook: wait exits 0 silent on timeout", w2.status === 0 && w2.stdout.trim() === "" && w2.stderr.trim() === "");
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "wait cap A"], henv);
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "wait cap B"], henv);
const w3 = runWait(["wait", "--from", "bob", "--timeout", "5", "--interval", "1", "--max", "1"], henv);
check("hook: wait --max caps delivery", w3.status === 2 && (w3.stderr.includes("wait cap A") !== w3.stderr.includes("wait cap B")));
check("hook: remainder follows wait via poll", run(["hook", "poll", "--from", "bob", "--style", "grok"], henv).includes("wait cap"));
check("hook: wait rejects bad timeout", runWait(["wait", "--from", "bob", "--timeout", "-1"], henv).status === 1);

// monitor: blocking event stream for grok's monitor tool (prints on
// arrival, silent otherwise, exits 0 on timeout)
const runMonitor = (args, env) =>
  new Promise((resolve) => {
    const child = spawn("node", [HOOK, ...args], { env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("close", (code) => resolve({ code, out, err }));
  });
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "monitor mail one"], henv);
const m1 = await runMonitor(["monitor", "--from", "bob", "--timeout", "6", "--interval", "1"], henv);
check("hook: monitor prints arrival then exits 0", m1.code === 0 && m1.out.includes("monitor mail one"));
check("hook: poll silent after monitor delivery", run(["hook", "poll", "--from", "bob", "--style", "grok"], henv).trim() === "");
const m2 = await runMonitor(["monitor", "--from", "bob", "--timeout", "2", "--interval", "1"], henv);
check("hook: monitor exits 0 silent on timeout", m2.code === 0 && m2.out.trim() === "");
const m3 = await runMonitor(["monitor", "--from", "bob", "--timeout", "2"], { ...henv, CREWBUS_DIR: path.join(henv.CREWBUS_DIR, "nope") });
check("hook: monitor refuses missing board", m3.code === 1 && (m3.out + m3.err).includes("no board"));

// unified tracking: hook-delivered mail is skipped by marker-aware readers,
// and a foreign delivered marker suppresses re-delivery
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "already seen elsewhere"], henv);
run(["cli", "register", "--from", "bob"], henv); // claim (session-start record predates tokens)
const bobDMs = JSON.parse(run(["cli", "inbox", "--from", "bob", "--json"], henv));
const foreignId = bobDMs[bobDMs.length - 1].id;
fs.mkdirSync(`${hookBoard}/delivered/bob`, { recursive: true });
fs.writeFileSync(`${hookBoard}/delivered/bob/${foreignId}.json`, JSON.stringify({ by: "external", at: new Date().toISOString() }) + "\n");
check("hook: foreign marker suppresses poll", run(["hook", "poll", "--from", "bob", "--style", "grok"], henv).trim() === "");

// idle gate: fresh mail within the window stays silent, then delivers
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "idle gated mail"], henv);
check("hook: --idle-after suppresses when recent", run(["hook", "poll", "--from", "bob", "--style", "grok", "--idle-after", "3600"], henv).trim() === "");
const cursorP = `${hookBoard}/cursors/bob.json`;
const cursorDoc = JSON.parse(fs.readFileSync(cursorP, "utf8"));
cursorDoc.at = new Date(Date.now() - 7200 * 1000).toISOString();
fs.writeFileSync(cursorP, JSON.stringify(cursorDoc, null, 2) + "\n");
check("hook: --idle-after delivers when stale", run(["hook", "poll", "--from", "bob", "--style", "grok", "--idle-after", "3600"], henv).includes("idle gated mail"));
fs.rmSync(hookBoard, { recursive: true, force: true });

// cross-direction: plugin push suppresses hook poll and vice versa
const xBoard = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cross-"));
const xenv = { ...process.env, CREWBUS_DIR: xBoard };
run(["cli", "register", "--from", "bob", "--session", "ses_bob"], xenv);
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "cross one"], xenv);
const pushes = [];
const stubClient = { session: { promptAsync: async (a) => { pushes.push(a); } }, app: { log: async () => true } };
const watchMod = await import(pathToFileURL(fileURLToPath(new URL("../opencode/plugins/dm-watch.js", import.meta.url))).href);
check(
  "plugin: dual default export (id + v1 server + v2 setup)",
  !!watchMod.default &&
    watchMod.default.id === "crewbus.dm-watch" &&
    watchMod.default.server === watchMod.DmWatchPlugin &&
    typeof watchMod.default.setup === "function"
);
// the plugin resolves the board like the live runtime: CREWBUS_DIR env of
// its own process, else <directory>/.crewbus
const savedBoardDir = process.env.CREWBUS_DIR;
process.env.CREWBUS_DIR = xBoard;
const watcher = await watchMod.DmWatchPlugin({ client: stubClient, directory: xBoard });
await new Promise((r) => setTimeout(r, 1600));
check("cross: plugin pushes first mail", pushes.length === 1);
check("cross: hook silent after plugin delivery", run(["hook", "poll", "--from", "bob", "--style", "grok"], xenv).trim() === "");
run(["cli", "send", "--from", "alice", "--to", "bob", "--body", "cross two"], xenv);
check("cross: hook delivers second mail", run(["hook", "poll", "--from", "bob", "--style", "grok"], xenv).includes("cross two"));
await new Promise((r) => setTimeout(r, 1600));
check("cross: plugin skips hook-delivered mail", pushes.length === 1);
await watcher.dispose();
if (savedBoardDir === undefined) delete process.env.CREWBUS_DIR;
else process.env.CREWBUS_DIR = savedBoardDir;
fs.rmSync(xBoard, { recursive: true, force: true });

// opencode v2 plugin setup: registers dm-send via ctx.tool.transform,
// registers the compaction hook, delivers via ctx.session.synthetic, and
// returns a disposer that stops polling.
const v2Root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-v2-"));
const v2Board = path.join(v2Root, ".crewbus");
fs.mkdirSync(path.join(v2Board, "dm"), { recursive: true });
fs.writeFileSync(path.join(v2Board, "board.json"), JSON.stringify({ name: "v2-board", version: 2 }) + "\n");
const v2env = { ...process.env, CREWBUS_DIR: v2Board };
delete v2env.CREWBUS_TOKEN;
delete v2env.CREWBUS_AGENT;
run(["cli", "register", "--from", "v2peer", "--session", "ses_v2_peer"], v2env);
run(["cli", "register", "--from", "v2sender"], v2env);
run(["cli", "send", "--from", "v2sender", "--to", "v2peer", "--body", "v2 synthetic mail"], v2env);
const v2PeerId = fs.readdirSync(path.join(v2Board, "dm", "v2peer")).filter((f) => f.endsWith(".json"))[0].replace(/\.json$/, "");
const synthetic = [];
const addedTools = [];
let compactionCb = null;
const v2ctx = {
  location: { directory: v2Root },
  session: {
    synthetic: async (arg) => { synthetic.push(arg); },
    hook: async (name, cb) => { if (name === "compaction") compactionCb = cb; },
  },
  tool: {
    transform: async (cb) => {
      cb({
        list: () => [],
        get: () => undefined,
        namespace: () => {},
        add: (tool) => addedTools.push(tool),
        update: () => {},
        remove: () => {},
      });
    },
  },
};
const v2dispose = await watchMod.default.setup(v2ctx);
check(
  "plugin v2: setup registers dm-send tool",
  addedTools.length === 1 &&
    addedTools[0].name === "dm-send" &&
    !!addedTools[0].input &&
    addedTools[0].input.type === "object" &&
    Array.isArray(addedTools[0].input.required) &&
    addedTools[0].input.required.includes("from") &&
    typeof addedTools[0].execute === "function"
);
check("plugin v2: setup registers compaction hook", typeof compactionCb === "function");
const v2ToolOut = await addedTools[0].execute({ from: "v2agent", to: "v2other", body: "from v2 tool" }, { sessionID: "ses_v2_tool" });
check(
  "plugin v2: registered tool executes",
  !!v2ToolOut && typeof v2ToolOut.content === "string" && v2ToolOut.content.includes("sent ") && fs.existsSync(path.join(v2Board, "dm", "v2other"))
);
const v2AgentDoc = JSON.parse(fs.readFileSync(path.join(v2Board, "agents", "v2agent.json"), "utf8"));
check("plugin v2: tool captures sessionID", v2AgentDoc.sessionId === "ses_v2_tool");
let v2pushed = 0;
for (let i = 0; i < 30 && v2pushed === 0; i++) {
  v2pushed = synthetic.length;
  if (!v2pushed) await new Promise((r) => setTimeout(r, 100));
}
check(
  "plugin v2: delivers via ctx.session.synthetic",
  v2pushed === 1 &&
    synthetic[0].sessionID === "ses_v2_peer" &&
    String(synthetic[0].text).includes("v2 synthetic mail") &&
    fs.existsSync(path.join(v2Board, "delivered", "v2peer", `${v2PeerId}.json`))
);
const v2event = { sessionID: "ses_v2_peer", system: [] };
await compactionCb(v2event);
check(
  "plugin v2: compaction hook appends identity card",
  v2event.system.length === 1 &&
    v2event.system[0].type === "text" &&
    String(v2event.system[0].text).includes("You are 'v2peer'") &&
    String(v2event.system[0].text).includes(v2Board)
);
v2dispose();
run(["cli", "send", "--from", "v2sender", "--to", "v2peer", "--body", "after dispose mail"], v2env);
await new Promise((r) => setTimeout(r, 1300));
check("plugin v2: cleanup stops watcher", synthetic.length === 1);
fs.rmSync(v2Root, { recursive: true, force: true });

// ------------------------------------------------------- per-worker model lists
check("models: comma list parsed + trimmed", JSON.stringify(parseModelList("a, b ,c")) === JSON.stringify(["a", "b", "c"]));
check("models: array accepted", JSON.stringify(parseModelList(["a", " b "])) === JSON.stringify(["a", "b"]));
check("models: single stays single", JSON.stringify(parseModelList("solo")) === JSON.stringify(["solo"]));
check("models: undefined/blank empty", parseModelList(undefined).length === 0 && parseModelList("").length === 0);
check("models: index cycles", modelForIndex(["a", "b"], 0) === "a" && modelForIndex(["a", "b"], 2) === "a" && modelForIndex(["a", "b"], 3) === "b");
check("models: empty -> undefined", modelForIndex([], 0) === undefined);
check("models: too long flagged", modelListErrors(["x".repeat(101)]).length === 1 && modelListErrors(["ok"]).length === 0);
check("models: bracketed params keep commas in one entry", JSON.stringify(parseModelList("cursor/claude[context=1m,effort=high],gpt-5")) === JSON.stringify(["cursor/claude[context=1m,effort=high]", "gpt-5"]));
check("reasoning: comma list parsed + trimmed", JSON.stringify(parseReasoningList("low, high ,max")) === JSON.stringify(["low", "high", "max"]));
check("reasoning: array accepted", JSON.stringify(parseReasoningList(["low", " high "])) === JSON.stringify(["low", "high"]));
check("reasoning: undefined/blank empty", parseReasoningList(undefined).length === 0 && parseReasoningList("").length === 0);
check("reasoning: index cycles", reasoningForIndex(["low", "high"], 0) === "low" && reasoningForIndex(["low", "high"], 2) === "low" && reasoningForIndex(["low", "high"], 3) === "high");
check("reasoning: empty -> undefined", reasoningForIndex([], 0) === undefined);
check("reasoning: too long flagged", reasoningListErrors(["x".repeat(101)]).length === 1 && reasoningListErrors(["high"]).length === 0);

// ------------------------------------------------------- harness session-id capture (respawn slice 1)
const tO = buildSpawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("capture: opencode --format json", tO.args.includes("--format") && tO.args[tO.args.indexOf("--format") + 1] === "json");
const tC = buildSpawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("capture: claude --output-format json", tC.args.includes("--output-format") && tC.args[tC.args.indexOf("--output-format") + 1] === "json");
const tG = buildSpawnTarget({ harness: "grok", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("capture: grok --output-format json", tG.args.includes("--output-format") && tG.args[tG.args.indexOf("--output-format") + 1] === "json");
const tX = buildSpawnTarget({ harness: "codex", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("capture: codex exec --json", tX.args.includes("--json"));
check("spawn: codex -c TOML values keep quotes", tX.args.some((a) => /^mcp_servers\.crewbus\.args=\["[^"]+"\]$/.test(a)) && tX.args.includes('approval_policy="never"'));
const rx = resolveHarnessExe("codex");
check("spawn: codex direct exe when resolvable", rx ? (tX.shell === false && tX.exe === rx) : (tX.shell === true && tX.exe === "codex"));
check("capture: codex thread.started", extractHarnessSessionId("codex", JSON.stringify({ type: "thread.started", thread_id: "thread-abc" })) === "thread-abc");
check("capture: claude session_id", extractHarnessSessionId("claude", JSON.stringify({ type: "result", session_id: "abc-123" })) === "abc-123");
check("capture: opencode step_start", extractHarnessSessionId("opencode", "junk line\n" + JSON.stringify({ type: "step_start", sessionID: "ses_abc" })) === "ses_abc");
check("capture: grok sessionId", extractHarnessSessionId("grok", JSON.stringify({ sessionId: "xyz", foo: 1 })) === "xyz");
check("capture: nested session.id", extractHarnessSessionId("opencode", JSON.stringify({ session: { id: "nested-1" } })) === "nested-1");
const PRE_UUID = "11111111-2222-4333-8444-555555555555";
const tCp = buildSpawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", sessionId: PRE_UUID });
check("capture: claude --session-id preassign", tCp.args.includes("--session-id") && tCp.args[tCp.args.indexOf("--session-id") + 1] === PRE_UUID);
const tGp = buildSpawnTarget({ harness: "grok", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", sessionId: PRE_UUID });
check("capture: grok -s preassign", tGp.args.includes("-s") && tGp.args[tGp.args.indexOf("-s") + 1] === PRE_UUID);
const tQ = buildSpawnTarget({ harness: "qwen", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("capture: qwen --output-format json", tQ.args.includes("--output-format") && tQ.args[tQ.args.indexOf("--output-format") + 1] === "json");
check("capture: qwen session_id", extractHarnessSessionId("qwen", JSON.stringify({ type: "result", session_id: "qwen-456" })) === "qwen-456");
const tQp = buildSpawnTarget({ harness: "qwen", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", sessionId: PRE_UUID });
check("capture: qwen --session-id preassign", tQp.args.includes("--session-id") && tQp.args[tQp.args.indexOf("--session-id") + 1] === PRE_UUID);

// deepseek (headless profile, JSON stream, model patched via generated overlay)
const dsRoot = ensureBoard(fs.mkdtempSync(path.join(os.tmpdir(), "cb-ds-root-"))).root;
const tDs = buildSpawnTarget({ harness: "deepseek", cwd: dsRoot, root: dsRoot, name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("capture: deepseek headless profile + --json", tDs.args.includes("--profile") && tDs.args[tDs.args.indexOf("--profile") + 1] === "headless" && tDs.args.includes("--json"));
check("capture: deepseek supervised flags + stdin", tDs.args.includes("--permission-mode") && tDs.args[tDs.args.indexOf("--permission-mode") + 1] === "workspace-write" && tDs.args[tDs.args.indexOf("--approval-policy") + 1] === "ask" && tDs.stdinPath === "/tmp/x.md");
check("capture: deepseek strips preassign", !buildSpawnTarget({ harness: "deepseek", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", sessionId: PRE_UUID }).args.includes("--session-id"));
const tDsAuto = buildSpawnTarget({ harness: "deepseek", cwd: "/tmp", root: dsRoot, name: "w", promptPath: "/tmp/x.md", prompt: "p", auto: true });
check("capture: deepseek auto flags", tDsAuto.args[tDsAuto.args.indexOf("--permission-mode") + 1] === "danger-full-access" && tDsAuto.args[tDsAuto.args.indexOf("--approval-policy") + 1] === "never");
const dsModelPath = deepSeekModelOverlayPath(dsRoot, "deepseek-v4-pro");
const tDsModel = buildSpawnTarget({ harness: "deepseek", cwd: dsRoot, root: dsRoot, model: "deepseek-v4-pro", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
const patchIdx = tDsModel.args.indexOf("--patch");
check("capture: deepseek model overlay arg", dsModelPath && tDsModel.args[patchIdx + 1] === dsModelPath && !tDsModel.args.includes("--model"));
check("capture: deepseek dry target does not write overlay", !fs.existsSync(dsModelPath));
const dsModelOnlyPath = deepSeekModelOverlayPath(dsRoot, "deepseek-v4-pro");
const dsOverlayWritten = writeDeepSeekModelOverlay(dsRoot, "deepseek-v4-pro");
const dsOverlayText = fs.readFileSync(dsOverlayWritten, "utf8");
check("capture: deepseek model-only path keeps historical hash", dsModelOnlyPath === path.join(dsRoot, "logs", "dsh-overlays", `model-${crypto.createHash("sha256").update("deepseek-v4-pro").digest("hex").slice(0, 16)}.yml`));
check("capture: deepseek model overlay nested config row", dsOverlayText === `- id: agent-default-model\n  config:\n    provider: "deepseek-official"\n    model: "deepseek-v4-pro"\n`);
check("capture: deepseek JSONL session event", extractHarnessSessionId("deepseek", JSON.stringify({ type: "session", sessionId: "session-abc", cwd: "/tmp" }) + "\n" + JSON.stringify({ type: "text", text: "hi" })) === "session-abc");
const dsRes = resolveHarnessExe("deepseek");
check("capture: deepseek dsh resolver", dsRes ? (tDs.shell === false && tDs.exe === dsRes) : (tDs.shell === true && tDs.exe === "dsh"));

check("capture: no preassign without id", !buildSpawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" }).args.includes("--session-id"));
check("capture: junk null", extractHarnessSessionId("codex", "plain text\nnot json") === null);
check("capture: empty null", extractHarnessSessionId("claude", "") === null && extractHarnessSessionId("claude", null) === null);
check("capture: non-string ignored", extractHarnessSessionId("claude", JSON.stringify({ session_id: 42 })) === null);
const capBoard = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cap-"));
const capD = ensureBoard(capBoard);
check("capture: board has worker-sessions dir", fs.existsSync(path.join(capBoard, "worker-sessions")));
fs.writeFileSync(path.join(capBoard, "agents", "cap1.json"), JSON.stringify({ name: "cap1", spawnedPid: 999999999, spawnedBy: "lead", briefId: "msg-x" }));
fs.mkdirSync(path.join(capBoard, "logs"), { recursive: true });
fs.writeFileSync(path.join(capBoard, "logs", "cap1-261004-000000.log"), "booting\n" + JSON.stringify({ type: "result", session_id: "sess-cap-1" }) + "\n");
const synced = syncWorkerSession(capD, "cap1");
check("capture: sync extracts id from log", !!synced && synced.harnessSessionId === "sess-cap-1");
check("capture: doc persists", readWorkerSession(capD, "cap1").harnessSessionId === "sess-cap-1");
check("capture: workerStatus carries id", workerStatus(capD, "cap1", 5).harnessSessionId === "sess-cap-1");
fs.writeFileSync(path.join(capBoard, "agents", "cap2.json"), JSON.stringify({ name: "cap2", spawnedPid: 999999998, spawnedBy: "lead", briefId: "msg-y" }));
fs.writeFileSync(path.join(capBoard, "logs", "cap2-261004-000000.log"), "plain text, no json here\n");
check("capture: null when no id", (syncWorkerSession(capD, "cap2") || {}).harnessSessionId === undefined);
const cap2doc = readWorkerSession(capD, "cap2");
check("capture: guard recorded", !!cap2doc && typeof cap2doc.checkedSize === "number");
bootWorker(capD, { harness: "opencode", cwd: capBoard, root: capD.root }, { to: "cap3", id: "msg-z", from: "lead", body: "b", logDir: path.join(capBoard, "logs") });
check("capture: boot writes binding doc", readWorkerSession(capD, "cap3").harness === "opencode");
bootWorker(capD, { harness: "opencode", cwd: capBoard, root: capD.root }, { to: "cap4", id: "msg-w", from: "lead", body: "b", logDir: path.join(capBoard, "logs"), sessionId: PRE_UUID });
const cap4doc = readWorkerSession(capD, "cap4");
check("capture: boot records preassigned id", cap4doc.harnessSessionId === PRE_UUID && cap4doc.idSource === "preassigned");
fs.appendFileSync(cap4doc.logPath, JSON.stringify({ type: "result", session_id: PRE_UUID }) + "\n");
check("capture: log corroboration confirms", syncWorkerSession(capD, "cap4").idSource === "preassigned-confirmed");
bootWorker(capD, { harness: "opencode", cwd: capBoard, root: capD.root }, { to: "cap5", id: "msg-v", from: "lead", body: "b", logDir: path.join(capBoard, "logs"), sessionId: PRE_UUID });
const cap5doc = readWorkerSession(capD, "cap5");
fs.appendFileSync(cap5doc.logPath, JSON.stringify({ session_id: "other-id-9" }) + "\n");
  const cap5synced = syncWorkerSession(capD, "cap5");
  check("capture: log disagreement overrides", cap5synced.harnessSessionId === "other-id-9" && cap5synced.idSource === "log-override");
  const cap5log0 = fs.readFileSync(cap5doc.logPath, "utf8").split("\n")[0];
  check("capture: boot line leads the log", cap5log0.startsWith("# crewbus boot cap5") && cap5log0.includes("brief msg-v"));
  const cap4st = workerStatus(capD, "cap4", 1);
  check("status: log size + mtime + idle surfaced", typeof cap4st.logSize === "number" && typeof cap4st.logMtimeMs === "number" && typeof cap4st.logIdleMs === "number");
  // --- opencode storage fallback (probeOpencodeStorage via syncWorkerSession):
  // bootWorker would launch a real harness, so these craft binding docs.
  const mkOcWorker = (nm) => {
    fs.writeFileSync(path.join(capBoard, "agents", `${nm}.json`), JSON.stringify({ name: nm, spawnedPid: 999999994, spawnedBy: "lead", briefId: "msg-o" }));
    const lp = path.join(capBoard, "logs", `${nm}-261004-000000.log`);
    fs.writeFileSync(lp, `# crewbus boot ${nm} at 2026-10-04T00:00:00.000Z brief msg-o (no json events yet)\n`);
    fs.writeFileSync(path.join(capBoard, "worker-sessions", `${nm}.json`), JSON.stringify({ name: nm, harness: "opencode", spawnedPid: 999999994, spawnedAt: new Date().toISOString(), briefId: "msg-o", cwd: capBoard, logPath: lp }));
    return lp;
  };
  const oc1Log = mkOcWorker("ocs1");
  let ocs1Calls = 0;
  const oc1 = syncWorkerSession(capD, "ocs1", undefined, () => { ocs1Calls++; return "ses_storage_fixed"; });
  check("capture: storage probe records id", oc1.harnessSessionId === "ses_storage_fixed" && oc1.idSource === "storage" && !!oc1.capturedAt && typeof oc1.storageCheckedAt === "string");
  const oc1b = syncWorkerSession(capD, "ocs1", undefined, () => { ocs1Calls++; return "ses_second_thought"; });
  check("capture: captured id not re-probed", oc1b.harnessSessionId === "ses_storage_fixed" && ocs1Calls === 1);
  fs.appendFileSync(oc1Log, JSON.stringify({ type: "step_start", sessionID: "ses_log_later" }) + "\n");
  const oc1c = syncWorkerSession(capD, "ocs1", undefined, () => { ocs1Calls++; return "ses_second_thought"; });
  check("capture: log beats storage once the log speaks", oc1c.harnessSessionId === "ses_log_later" && (oc1c.idSource === "log" || oc1c.idSource === "log-override"));
  const oc2Log = mkOcWorker("ocs2");
  let ocs2Calls = 0;
  const oc2Probe = () => { ocs2Calls++; return null; };
  const oc2 = syncWorkerSession(capD, "ocs2", undefined, oc2Probe);
  check("capture: storage null keeps id unset", oc2.harnessSessionId === undefined && ocs2Calls === 1 && typeof oc2.storageCheckedAt === "string");
  const oc2b = syncWorkerSession(capD, "ocs2", undefined, oc2Probe);
  check("capture: storage probe rate-limited (~30s guard)", oc2b.harnessSessionId === undefined && ocs2Calls === 1);
  const oc2doc = readWorkerSession(capD, "ocs2");
  oc2doc.storageCheckedAt = new Date(Date.now() - 31000).toISOString();
  fs.writeFileSync(path.join(capBoard, "worker-sessions", "ocs2.json"), JSON.stringify(oc2doc) + "\n");
  syncWorkerSession(capD, "ocs2", undefined, oc2Probe);
  check("capture: storage probe retries after the guard window", ocs2Calls === 2);
  const oc3Log = mkOcWorker("ocs3");
  fs.appendFileSync(oc3Log, JSON.stringify({ type: "step_start", sessionID: "ses_log_3" }) + "\n");
  let ocs3Calls = 0;
  const oc3 = syncWorkerSession(capD, "ocs3", undefined, () => { ocs3Calls++; return "ses_db_3"; });
  check("capture: log wins when both sources present", oc3.harnessSessionId === "ses_log_3" && oc3.idSource === "log");
  const genProbe = syncWorkerSession(capD, "cap2", undefined, () => { ocs3Calls++; return "ses_never"; });
  check("capture: non-opencode harness never probes storage", genProbe.harnessSessionId === undefined && ocs3Calls === 0);
  // probeOpencodeStorage against a real temp sqlite DB (needs node:sqlite,
  // Node >= 22 — skipped silently below that floor like the runtime does)
  let ocSqlite = null;
  try { ocSqlite = await import("node:sqlite"); } catch {}
  if (ocSqlite && typeof ocSqlite.DatabaseSync === "function") {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-ocdb-"));
    const dbPath = path.join(dbDir, "opencode.db");
    const odb = new ocSqlite.DatabaseSync(dbPath);
    odb.exec("CREATE TABLE session (id TEXT, title TEXT, directory TEXT, time_created INTEGER)");
    const ins = odb.prepare("INSERT INTO session (id, title, directory, time_created) VALUES (?, ?, ?, ?)");
    const hitAt = Date.now() - 60 * 1000;
    const spawnAt = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    ins.run("ses_db_hit", "crewbus:probe-1", "C:/WorkSpace/Proj-1", hitAt);
    ins.run("ses_db_older_out_of_window", "crewbus:probe-1", "C:/WorkSpace/Proj-1", hitAt - 10 * 60 * 1000);
    ins.run("ses_db_other_title", "crewbus:probe-else", "C:/WorkSpace/Proj-1", hitAt - 60 * 1000);
    ins.run("ses_db_other_dir", "crewbus:probe-1", "C:/Elsewhere", hitAt - 60 * 1000);
    ins.run("ses_db_only_old", "crewbus:probe-old", "C:/WorkSpace/Proj-1", hitAt - 10 * 60 * 1000);
    check("storage: probes newest row inside the window", probeOpencodeStorage({ name: "probe-1", cwd: "C:\\workspace\\proj-1", spawnedAt: spawnAt, dbPath }) === "ses_db_hit");
    check("storage: norm backslashes + case", probeOpencodeStorage({ name: "probe-1", cwd: "C:/WORKSPACE/PROJ-1", spawnedAt: spawnAt, dbPath }) === "ses_db_hit");
    check("storage: unknown title null", probeOpencodeStorage({ name: "probe-none", cwd: "C:\\workspace\\proj-1", spawnedAt: spawnAt, dbPath }) === null);
    check("storage: other directory null", probeOpencodeStorage({ name: "probe-1", cwd: "C:\\NoWhere", spawnedAt: spawnAt, dbPath }) === null);
    check("storage: out-of-window only null", probeOpencodeStorage({ name: "probe-old", cwd: "C:\\workspace\\proj-1", spawnedAt: spawnAt, dbPath }) === null);
    check("storage: bad spawn time refuses to guess", probeOpencodeStorage({ name: "probe-1", cwd: "C:\\workspace\\proj-1", spawnedAt: "not-a-date", dbPath }) === null);
    const emptyDb = path.join(dbDir, "empty.db");
    new ocSqlite.DatabaseSync(emptyDb).exec("CREATE TABLE other (x TEXT)");
    check("storage: schema drift null (no session table)", probeOpencodeStorage({ name: "probe-1", cwd: "C:\\workspace\\proj-1", spawnedAt: spawnAt, dbPath: emptyDb }) === null);
    check("storage: missing db null", probeOpencodeStorage({ name: "probe-1", cwd: "C:\\workspace\\proj-1", spawnedAt: spawnAt, dbPath: path.join(dbDir, "absent.db") }) === null);
    const v2dbPath = path.join(dbDir, "opencode-v2.db");
    const odb2 = new ocSqlite.DatabaseSync(v2dbPath);
    odb2.exec("CREATE TABLE session_v2 (id TEXT, title TEXT, directory TEXT, time_created INTEGER)");
    const ins2 = odb2.prepare("INSERT INTO session_v2 (id, title, directory, time_created) VALUES (?, ?, ?, ?)");
    ins2.run("ses_v2_hit", "crewbus:probe-1", "C:/WorkSpace/Proj-1", hitAt);
    ins2.run("ses_v2_old", "crewbus:probe-1", "C:/WorkSpace/Proj-1", hitAt - 10 * 60 * 1000);
    ins2.run("ses_v2_other", "crewbus:probe-else", "C:/WorkSpace/Proj-1", hitAt - 60 * 1000);
    ins2.run("ses_v2_only_old", "crewbus:probe-old", "C:/WorkSpace/Proj-1", hitAt - 10 * 60 * 1000);
    check("storage v2: reads session_v2 table", probeOpencodeStorage({ name: "probe-1", cwd: "C:\\workspace\\proj-1", spawnedAt: spawnAt, dbPath: v2dbPath }) === "ses_v2_hit");
    check("storage v2: out-of-window only null", probeOpencodeStorage({ name: "probe-old", cwd: "C:\\workspace\\proj-1", spawnedAt: spawnAt, dbPath: v2dbPath }) === null);
    const st2 = opencodeStorageStatus(v2dbPath);
    check("storage v2: status reports session_v2", st2.status === "ok" && st2.table === "session_v2" && st2.sqliteAvailable === true);
    odb2.close();
    const st1 = opencodeStorageStatus(dbPath);
    check("storage v1: status reports session", st1.status === "ok" && st1.table === "session");
    check("storage: status drift + no-db", opencodeStorageStatus(emptyDb).status === "drift" && opencodeStorageStatus(path.join(dbDir, "absent.db")).status === "no-db");
    odb.close();
    for (let i = 0; i < 10; i++) {
      try { fs.rmSync(dbDir, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
  }
  check("storage: resolveOpencodeExe sane", resolveOpencodeExe() === null || (typeof resolveOpencodeExe() === "string" && fs.existsSync(resolveOpencodeExe())));
  check("opencode version: parse v1 line", parseOpencodeMajorVersion("1.19.6") === 1 && parseOpencodeMajorVersion("opencode v1.19.6") === 1);
  check(
    "opencode version: parse v2 line",
    parseOpencodeMajorVersion("opencode v2.6.7") === 2 &&
      parseOpencodeMajorVersion("opencode/2.6.7") === 2 &&
      parseOpencodeMajorVersion("v2.6.7") === 2
  );
  check("opencode version: unknown null", parseOpencodeMajorVersion("garbage") === null && parseOpencodeMajorVersion("") === null);
  const tGO = buildSpawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
  check("spawn: opencode direct exe when resolvable", resolveOpencodeExe() ? (tGO.shell === false && tGO.exe === resolveOpencodeExe()) : (tGO.shell === true && tGO.exe === "opencode"));
  if (process.platform !== "win32") {
    const verDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-ocver-"));
    const mkOcVer = (name, line) => {
      const p = path.join(verDir, name);
      fs.writeFileSync(p, `#!/bin/sh\necho "${line}"\n`);
      fs.chmodSync(p, 0o755);
      return p;
    };
    const ocV1 = mkOcVer("oc-v1", "opencode v1.19.6");
    const ocV2 = mkOcVer("oc-v2", "opencode v2.6.7");
    const ocBad = mkOcVer("oc-bad", "not a version");
    const savedOcExe = process.env.OPENCODE_EXE;
    try {
      process.env.OPENCODE_EXE = ocV2;
      check("opencode version: resolves v2 shim", resolveOpencodeMajorVersion() === 2);
      const tV2 = buildSpawnTarget({ harness: "opencode", cwd: "/tmp/oc-v2-cwd", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
      check(
        "spawn: opencode v2 omits --dir (cwd is authoritative)",
        tV2.shell === false && tV2.exe === ocV2 && !tV2.args.includes("--dir") && tV2.args.includes("--file") && tV2.args.includes("--format")
      );
      const rtV2 = buildRespawnTarget({ harness: "opencode", cwd: "/tmp/oc-v2-cwd", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "ses_v2" });
      check(
        "respawn: opencode v2 omits --dir and keeps --session",
        !rtV2.args.includes("--dir") && rtV2.args.includes("--session") && rtV2.args[rtV2.args.indexOf("--session") + 1] === "ses_v2"
      );
      process.env.OPENCODE_EXE = ocV1;
      check("opencode version: resolves v1 shim", resolveOpencodeMajorVersion() === 1);
      const tV1 = buildSpawnTarget({ harness: "opencode", cwd: "/tmp/oc-v1-cwd", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
      check(
        "spawn: opencode v1 keeps --dir",
        tV1.args.includes("--dir") && tV1.args[tV1.args.indexOf("--dir") + 1] === "/tmp/oc-v1-cwd"
      );
      const rtV1 = buildRespawnTarget({ harness: "opencode", cwd: "/tmp/oc-v1-cwd", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "ses_v1" });
      check(
        "respawn: opencode v1 keeps --dir and --session",
        rtV1.args.includes("--dir") && rtV1.args[rtV1.args.indexOf("--dir") + 1] === "/tmp/oc-v1-cwd" && rtV1.args.includes("--session")
      );
      process.env.OPENCODE_EXE = ocBad;
      check("opencode version: unparsable shim null", resolveOpencodeMajorVersion() === null);
      const tBad = buildSpawnTarget({ harness: "opencode", cwd: "/tmp/oc-bad-cwd", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
      check(
        "spawn: unknown opencode version keeps --dir (safe default)",
        tBad.args.includes("--dir") && tBad.args[tBad.args.indexOf("--dir") + 1] === "/tmp/oc-bad-cwd"
      );
    } finally {
      process.env.OPENCODE_EXE = savedOcExe;
      fs.rmSync(verDir, { recursive: true, force: true });
    }
  }
// the detached boot child can hold its log file briefly on Windows — retry
for (let i = 0; i < 10; i++) {
  try {
    fs.rmSync(capBoard, { recursive: true, force: true });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}

// ------------------------------------------------------- respawn targets (slice 2)
const rtO = buildRespawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
check("respawn: opencode --session", rtO.args.includes("--session") && rtO.args[rtO.args.indexOf("--session") + 1] === "SID" && rtO.args.includes("--file"));
const rtC = buildRespawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
check("respawn: claude --resume, no --session-id", rtC.args.includes("--resume") && rtC.args[rtC.args.indexOf("--resume") + 1] === "SID" && !rtC.args.includes("--session-id") && rtC.stdinPath === "/p.md");
const rtX = buildRespawnTarget({ harness: "codex", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "hello", sessionId: "SID" });
const rxi = rtX.args.indexOf("resume");
check("respawn: codex resume placement", rxi !== -1 && rtX.args[rxi + 1] === "SID" && rtX.args[rtX.args.length - 1].includes("catch-up brief at /p.md") && rtX.args.indexOf("--sandbox") < rxi);
const rtG = buildRespawnTarget({ harness: "grok", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
check("respawn: grok -r", rtG.args.includes("-r") && rtG.args[rtG.args.indexOf("-r") + 1] === "SID");
const rtA = buildRespawnTarget({ harness: "antigravity", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
check("respawn: agy --conversation", rtA.args.includes("--conversation") && rtA.args[rtA.args.indexOf("--conversation") + 1] === "SID");
const rtCu = buildRespawnTarget({ harness: "cursor", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
check("respawn: cursor --resume", rtCu.args.includes("--resume") && rtCu.args[rtCu.args.indexOf("--resume") + 1] === "SID");
const rtQ = buildRespawnTarget({ harness: "qwen", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
check("respawn: qwen --resume", rtQ.args.includes("--resume") && rtQ.args[rtQ.args.indexOf("--resume") + 1] === "SID");
const rtDs = buildRespawnTarget({ harness: "deepseek", cwd: "/tmp", root: dsRoot, model: "deepseek-v4-pro", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "session-SID" });
check("respawn: deepseek --session-id app flag", rtDs.args[rtDs.args.length - 2] === "--session-id" && rtDs.args[rtDs.args.length - 1] === "session-SID" && rtDs.args.indexOf("--patch") < rtDs.args.indexOf("--json") && rtDs.stdinPath === "/p.md");
const rtDsFresh = buildRespawnTarget({ harness: "deepseek", cwd: "/tmp", root: dsRoot, name: "w", promptPath: "/p.md", prompt: "c", sessionId: null });
check("respawn: deepseek fresh omits session flag", !rtDsFresh.args.includes("--session-id") && rtDsFresh.args.includes("--json"));

const rtN = buildRespawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: null });
check("respawn: opencode fresh (no resume flags)", !rtN.args.join(" ").includes("resume") && !rtN.args.join(" ").includes("session"));
const brief = buildRespawnBrief({ name: "w", attempt: 2, origPromptPath: "/l/w.prompt.md", briefId: "msg-1", harnessSessionId: "SID", harness: "claude", orchestrator: "orchestrator", extraBody: "hurry" });
check("respawn: brief threads + attempt", brief.includes("attempt 2") && brief.includes("/l/w.prompt.md") && brief.includes("--reply msg-1") && brief.includes("hurry") && brief.includes("SID"));
const briefG = buildRespawnBrief({ name: "w", attempt: 1, origPromptPath: "/l/w.prompt.md", briefId: "msg-1", harnessSessionId: null, harness: "opencode", orchestrator: "orchestrator" });
check("respawn: opencode brief fresh", briefG.includes("fresh session"));
const briefO = buildRespawnBrief({ name: "w", attempt: 1, origPromptPath: "/l/w.prompt.md", briefId: "msg-1", harnessSessionId: null, harness: "opencode", orchestrator: "orchestrator" });
check("respawn: opencode fresh brief wording", briefO.includes("fresh session (opencode session id could not be captured") && !briefO.includes("prior context intact") && briefO.includes("checkpoints are your memory"));

// ------------------------------------------------------- reasoning selection
const rClaude = buildSpawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
check("reasoning: claude --effort <level>", rClaude.args.includes("--effort") && rClaude.args[rClaude.args.indexOf("--effort") + 1] === "high");
const rClaudeUnset = buildSpawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("reasoning: claude unset omits --effort", !rClaudeUnset.args.includes("--effort"));
const rCodex = buildSpawnTarget({ harness: "codex", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", model: "gpt-6", reasoning: "medium" });
check("reasoning: codex exec --effort <level>", rCodex.args.includes("--effort") && rCodex.args[rCodex.args.indexOf("--effort") + 1] === "medium");
const rCodexUnset = buildSpawnTarget({ harness: "codex", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", model: "gpt-6" });
check("reasoning: codex unset omits --effort", !rCodexUnset.args.includes("--effort"));
const rGrok = buildSpawnTarget({ harness: "grok", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "xhigh" });
check("reasoning: grok --reasoning-effort <level>", rGrok.args.includes("--reasoning-effort") && rGrok.args[rGrok.args.indexOf("--reasoning-effort") + 1] === "xhigh");
const rGrokUnset = buildSpawnTarget({ harness: "grok", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("reasoning: grok unset omits --reasoning-effort", !rGrokUnset.args.includes("--reasoning-effort"));
const rAgy = buildSpawnTarget({ harness: "antigravity", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "low" });
check("reasoning: antigravity --effort <level>", rAgy.args.includes("--effort") && rAgy.args[rAgy.args.indexOf("--effort") + 1] === "low");
const rAgyUnset = buildSpawnTarget({ harness: "antigravity", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("reasoning: antigravity unset omits --effort", !rAgyUnset.args.includes("--effort"));

// cursor: effort lives inside model[...] and requires a model
let cursorNoModel = false;
try {
  buildSpawnTarget({ harness: "cursor", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
} catch (e) {
  cursorNoModel = /cursor reasoning requires a model/.test(String((e && e.message) || e));
}
check("reasoning: cursor without model refused clearly", cursorNoModel && !!reasoningTargetError("cursor", "high", undefined));
const rCursor = buildSpawnTarget({ harness: "cursor", model: "claude-4", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
check("reasoning: cursor merges effort into bare model", rCursor.args[rCursor.args.indexOf("--model") + 1] === "claude-4[effort=high]");
const rCursorExisting = buildSpawnTarget({ harness: "cursor", model: "claude-4[context=1m,effort=low,fast=false]", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
check("reasoning: cursor replaces existing effort in params", rCursorExisting.args[rCursorExisting.args.indexOf("--model") + 1] === "claude-4[context=1m,effort=high,fast=false]");
check("reasoning: cursor apply helper preserves other params", applyCursorReasoning("m[a=1,b=2]", "low") === "m[a=1,b=2,effort=low]");
const rCursorUnset = buildSpawnTarget({ harness: "cursor", model: "claude-4[context=1m]", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("reasoning: cursor unset leaves model untouched", rCursorUnset.args[rCursorUnset.args.indexOf("--model") + 1] === "claude-4[context=1m]");

// opencode: unknown/v1 uses --variant; v2 merges #variant into -m
const rOcV1 = buildSpawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
check("reasoning: opencode v1/unknown uses standalone --variant", rOcV1.args.includes("--variant") && rOcV1.args[rOcV1.args.indexOf("--variant") + 1] === "high");
const rOcV1Model = buildSpawnTarget({ harness: "opencode", model: "provider/model", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
check("reasoning: opencode v1 keeps -m and adds --variant", rOcV1Model.args[rOcV1Model.args.indexOf("-m") + 1] === "provider/model" && rOcV1Model.args[rOcV1Model.args.indexOf("--variant") + 1] === "high");
const rOcUnset = buildSpawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("reasoning: opencode unset omits --variant", !rOcUnset.args.includes("--variant"));
if (process.platform !== "win32") {
  const rOcDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-oc-reason-"));
  const rOcV2Exe = path.join(rOcDir, "oc-v2");
  fs.writeFileSync(rOcV2Exe, `#!/bin/sh\necho "opencode v2.6.7"\n`);
  fs.chmodSync(rOcV2Exe, 0o755);
  const savedOcExe = process.env.OPENCODE_EXE;
  try {
    process.env.OPENCODE_EXE = rOcV2Exe;
    check("reasoning: opencode v2 target error without model", /opencode v2 reasoning requires a model/.test(String(reasoningTargetError("opencode", "high", undefined) || "")));
    let ocV2NoModel = false;
    try {
      buildSpawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
    } catch (e) {
      ocV2NoModel = /opencode v2 reasoning requires a model/.test(String((e && e.message) || e));
    }
    check("reasoning: opencode v2 refuses reasoning without model", ocV2NoModel);
    const rOcV2 = buildSpawnTarget({ harness: "opencode", model: "provider/model", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
    check("reasoning: opencode v2 merges #variant into -m", rOcV2.args[rOcV2.args.indexOf("-m") + 1] === "provider/model#high" && !rOcV2.args.includes("--variant"));
    const rOcV2Replace = buildSpawnTarget({ harness: "opencode", model: "provider/model#low", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p", reasoning: "high" });
    check("reasoning: opencode v2 replaces existing variant", rOcV2Replace.args[rOcV2Replace.args.indexOf("-m") + 1] === "provider/model#high");
    const rOcV2Unset = buildSpawnTarget({ harness: "opencode", model: "provider/model", cwd: "/tmp", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
    check("reasoning: opencode v2 unset leaves -m untouched", rOcV2Unset.args[rOcV2Unset.args.indexOf("-m") + 1] === "provider/model" && !rOcV2Unset.args.includes("--variant"));
    const rOcV2Respawn = buildRespawnTarget({ harness: "opencode", model: "provider/model", reasoning: "high", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
    check("reasoning: opencode v2 respawn carries #variant", rOcV2Respawn.args[rOcV2Respawn.args.indexOf("-m") + 1] === "provider/model#high" && rOcV2Respawn.args.includes("--session"));
  } finally {
    if (savedOcExe === undefined) delete process.env.OPENCODE_EXE;
    else process.env.OPENCODE_EXE = savedOcExe;
    fs.rmSync(rOcDir, { recursive: true, force: true });
  }
}

// qwen: settings overlay env via QWEN_CODE_SYSTEM_SETTINGS_PATH (no CLI flag)
const rQRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cb-qwen-reason-"));
const rQTarget = buildSpawnTarget({ harness: "qwen", cwd: "/tmp", root: rQRoot, model: "qwen3.8-max", reasoning: "high", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
const rQOverlay = qwenReasoningOverlayPath(rQRoot, "high");
check("reasoning: qwen target carries overlay env, no CLI flag", !!rQTarget.env && rQTarget.env.QWEN_CODE_SYSTEM_SETTINGS_PATH === rQOverlay && rQTarget.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH === qwenSystemDefaultsPath(process.env) && !rQTarget.args.some((a) => /effort/i.test(a)));
check("reasoning: qwen dry target writes no overlay", !fs.existsSync(rQOverlay));
const rQUnset = buildSpawnTarget({ harness: "qwen", cwd: "/tmp", root: rQRoot, name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("reasoning: qwen unset omits overlay env", !rQUnset.env);
let qwenNoRoot = false;
try {
  buildSpawnTarget({ harness: "qwen", cwd: "/tmp", reasoning: "high", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
} catch (e) {
  qwenNoRoot = /requires a board root/.test(String((e && e.message) || e));
}
check("reasoning: qwen reasoning requires board root", qwenNoRoot);
const rQRespawn = buildRespawnTarget({ harness: "qwen", root: rQRoot, reasoning: "high", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
check("reasoning: qwen respawn carries overlay env", !!rQRespawn.env && rQRespawn.env.QWEN_CODE_SYSTEM_SETTINGS_PATH === rQOverlay && rQRespawn.args.includes("--resume"));
const savedQwenSettings = process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH;
const savedQwenDefaults = process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH;
try {
  const qBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-qwen-base-"));
  const qBaseSettings = path.join(qBaseDir, "system-settings.json");
  fs.writeFileSync(qBaseSettings, JSON.stringify({ ui: { theme: "x" }, model: { name: "qwen3.8-max", reasoningEffort: "low" } }), "utf8");
  process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH = qBaseSettings;
  delete process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH;
  check("reasoning: qwen honors settings path override", qwenSystemSettingsPath(process.env) === qBaseSettings);
  check("reasoning: qwen defaults path defaults beside settings", qwenSystemDefaultsPath(process.env) === path.join(qBaseDir, "system-defaults.json"));
  const qCustomDefaults = path.join(qBaseDir, "custom-defaults.json");
  process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH = qCustomDefaults;
  check("reasoning: qwen honors defaults path override", qwenSystemDefaultsPath(process.env) === qCustomDefaults);
  const qWritten = writeQwenReasoningOverlay(rQRoot, "high");
  const qDoc = JSON.parse(fs.readFileSync(qWritten, "utf8"));
  check("reasoning: qwen overlay merges base settings + sets effort", qWritten === rQOverlay && qDoc.ui.theme === "x" && qDoc.model.name === "qwen3.8-max" && qDoc.model.reasoningEffort === "high");
  check("reasoning: qwen overlay leaves base settings untouched", JSON.parse(fs.readFileSync(qBaseSettings, "utf8")).model.reasoningEffort === "low");
  const rQTargetCustom = buildSpawnTarget({ harness: "qwen", cwd: "/tmp", root: rQRoot, reasoning: "high", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
  check("reasoning: qwen target env follows custom defaults path", rQTargetCustom.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH === qCustomDefaults);
  fs.rmSync(qBaseDir, { recursive: true, force: true });
} finally {
  if (savedQwenSettings === undefined) delete process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH;
  else process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH = savedQwenSettings;
  if (savedQwenDefaults === undefined) delete process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH;
  else process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH = savedQwenDefaults;
  fs.rmSync(rQRoot, { recursive: true, force: true });
}

// deepseek: nested config overlay row; reasoning-only uses deepseek-flash
const dsReasonOnlyPath = deepSeekModelOverlayPath(dsRoot, undefined, "high");
const dsModelReasonPath = deepSeekModelOverlayPath(dsRoot, "deepseek-v4-pro", "high");
check("reasoning: deepseek overlay paths distinct per variant", !!dsReasonOnlyPath && dsReasonOnlyPath !== dsModelOnlyPath && dsReasonOnlyPath !== dsModelReasonPath && dsModelReasonPath !== dsModelOnlyPath);
const rDsReasonOnly = buildSpawnTarget({ harness: "deepseek", cwd: dsRoot, root: dsRoot, reasoning: "high", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
check("reasoning: deepseek reasoning-only adds overlay patch", rDsReasonOnly.args[rDsReasonOnly.args.indexOf("--patch") + 1] === dsReasonOnlyPath && !rDsReasonOnly.args.includes("--model"));
check("reasoning: deepseek dry target writes no overlay", !fs.existsSync(dsReasonOnlyPath));
const dsReasonOnlyText = fs.readFileSync(writeDeepSeekModelOverlay(dsRoot, undefined, "high"), "utf8");
check("reasoning: deepseek reasoning-only overlay nested default model", dsReasonOnlyText === `- id: agent-default-model\n  config:\n    provider: "deepseek-official"\n    model: "deepseek-flash"\n    reasoningEffort: "high"\n`);
const dsModelReasonText = fs.readFileSync(writeDeepSeekModelOverlay(dsRoot, "deepseek-v4-pro", "high"), "utf8");
check("reasoning: deepseek reasoning overlay keeps chosen model", dsModelReasonText === `- id: agent-default-model\n  config:\n    provider: "deepseek-official"\n    model: "deepseek-v4-pro"\n    reasoningEffort: "high"\n`);
let dsNoRoot = false;
try {
  buildSpawnTarget({ harness: "deepseek", cwd: "/tmp", reasoning: "high", name: "w", promptPath: "/tmp/x.md", prompt: "p" });
} catch (e) {
  dsNoRoot = /requires a board root/.test(String((e && e.message) || e));
}
check("reasoning: deepseek reasoning requires board root", dsNoRoot);

// respawn target carries reasoning flags
const rRtClaude = buildRespawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID", reasoning: "high" });
check("reasoning: claude respawn keeps --effort", rRtClaude.args.includes("--resume") && rRtClaude.args[rRtClaude.args.indexOf("--effort") + 1] === "high");
const rRtCodex = buildRespawnTarget({ harness: "codex", model: "m1", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID", reasoning: "medium" });
check("reasoning: codex respawn keeps --effort before resume", rRtCodex.args[rRtCodex.args.indexOf("--effort") + 1] === "medium" && rRtCodex.args.indexOf("--effort") < rRtCodex.args.indexOf("resume"));
const rRtDs = buildRespawnTarget({ harness: "deepseek", cwd: dsRoot, root: dsRoot, reasoning: "high", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "session-SID" });
check("reasoning: deepseek respawn uses reasoning overlay patch", rRtDs.args[rRtDs.args.indexOf("--patch") + 1] === dsReasonOnlyPath && rRtDs.args.includes("--session-id"));

// boot-side overlay writes + env propagation (POSIX shims; no real harness)
if (process.platform !== "win32") {
  const brRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cb-reason-boot-"));
  const brD = ensureBoard(brRoot);
  const brLog = path.join(brRoot, "logs");
  const savedEnv = {};
  for (const k of ["QWEN_EXE", "DEEPSEEK_EXE", "QWEN_CODE_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_DEFAULTS_PATH"]) savedEnv[k] = process.env[k];
  try {
    delete process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH;
    delete process.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH;
    const qCap = path.join(brRoot, "qwen-env.txt");
    const qShim = path.join(brRoot, "qwen-shim");
    fs.writeFileSync(qShim, `#!/bin/sh\nprintf '%s\\n%s\\n' "$QWEN_CODE_SYSTEM_SETTINGS_PATH" "$QWEN_CODE_SYSTEM_DEFAULTS_PATH" > "${qCap}"\n`);
    fs.chmodSync(qShim, 0o755);
    process.env.QWEN_EXE = qShim;
    bootWorker(brD, { harness: "qwen", cwd: brRoot, root: brRoot, model: "qwen3.8-max", reasoning: "high" }, { to: "qb1", id: "msg-qb1", from: "lead", body: "b", logDir: brLog });
    let qCapText = "";
    for (let i = 0; i < 60; i++) {
      try { qCapText = fs.readFileSync(qCap, "utf8"); } catch {}
      if (qCapText.trim() && qCapText.trim().split(/\r?\n/).length >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const qCapLines = qCapText.trim() ? qCapText.trim().split(/\r?\n/) : [];
    const qBootDoc = JSON.parse(fs.readFileSync(qwenReasoningOverlayPath(brRoot, "high"), "utf8"));
    check("reasoning: qwen boot writes overlay + passes env", qCapLines.length === 2 && qCapLines[0] === qwenReasoningOverlayPath(brRoot, "high") && qCapLines[1] === qwenSystemDefaultsPath(process.env) && qBootDoc.model.reasoningEffort === "high");
    check("reasoning: qwen boot records reasoning", readWorkerSession(brD, "qb1").reasoning === "high" && readWorkerSession(brD, "qb1").model === "qwen3.8-max");
    const dShim = path.join(brRoot, "dsh-shim");
    fs.writeFileSync(dShim, `#!/bin/sh\nexit 0\n`);
    fs.chmodSync(dShim, 0o755);
    process.env.DEEPSEEK_EXE = dShim;
    bootWorker(brD, { harness: "deepseek", cwd: brRoot, root: brRoot, model: "deepseek-v4-pro", reasoning: "medium" }, { to: "db1", id: "msg-db1", from: "lead", body: "b", logDir: brLog });
    const dsBootFile = deepSeekModelOverlayPath(brRoot, "deepseek-v4-pro", "medium");
    const dsBootText = fs.existsSync(dsBootFile) ? fs.readFileSync(dsBootFile, "utf8") : "";
    check("reasoning: deepseek boot writes nested overlay", dsBootText === `- id: agent-default-model\n  config:\n    provider: "deepseek-official"\n    model: "deepseek-v4-pro"\n    reasoningEffort: "medium"\n`);
    check("reasoning: deepseek boot records reasoning", readWorkerSession(brD, "db1").reasoning === "medium" && readWorkerSession(brD, "db1").model === "deepseek-v4-pro");
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (let i = 0; i < 10; i++) {
      try { fs.rmSync(brRoot, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
  }
}
const briefR2 = buildRespawnBrief({ name: "w", attempt: 1, origPromptPath: "/l/w.prompt.md", briefId: "msg-1", harnessSessionId: "SID", harness: "opencode", orchestrator: "orchestrator" });
check("respawn: opencode resumed brief unchanged", briefR2.includes("resumed opencode session SID") && briefR2.includes("prior context intact"));
const rtNoF = buildRespawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: null });
check("respawn: missing id boots fresh (no --session)", !rtNoF.args.includes("--session") && !rtNoF.args.join(" ").includes("undefined"));
const rtWithId = buildRespawnTarget({ harness: "opencode", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "c", sessionId: "SID" });
check("respawn: with id keeps --session", rtWithId.args.includes("--session") && rtWithId.args[rtWithId.args.indexOf("--session") + 1] === "SID");

const claudeAutoEnv = { PATH: "/bin", CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: "0" };
applyClaudePermissionEnv(claudeAutoEnv, "claude", true);
check("claude env: auto sets skip-permissions env", claudeAutoEnv.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS === "1");
const claudeAliasEnv = { PATH: "/bin", claude_code_even_more_dangerously_skip_permissions: "1" };
applyClaudePermissionEnv(claudeAliasEnv, "claude", false);
check("claude env: non-auto drops inherited skip env (case-insensitive)", !Object.keys(claudeAliasEnv).some((k) => k.toLowerCase() === "claude_code_even_more_dangerously_skip_permissions") && claudeAliasEnv.PATH === "/bin");
const claudeCanonicalEnv = {};
applyClaudePermissionEnv(claudeCanonicalEnv, "claude", false);
check("claude env: non-auto leaves skip env absent", claudeCanonicalEnv.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS === undefined);
applyClaudePermissionEnv(claudeCanonicalEnv, "codex", true);
check("claude env: other harnesses unchanged", Object.keys(claudeCanonicalEnv).length === 0);
const claudeAliasAutoEnv = { claude_code_even_more_dangerously_skip_permissions: "1" };
applyClaudePermissionEnv(claudeAliasAutoEnv, "claude", true);
check("claude env: auto canonicalizes inherited skip env", claudeAliasAutoEnv.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS === "1" && Object.keys(claudeAliasAutoEnv).length === 1);
const tClaudeAuto = buildSpawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "p", auto: true });
const tClaudeSafe = buildSpawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "p", auto: false });
check("claude env: auto spawn keeps skip flag / non-auto omits it", tClaudeAuto.args.includes("--dangerously-skip-permissions") && !tClaudeSafe.args.includes("--dangerously-skip-permissions"));
const tClaudeAutoRespawn = buildRespawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "p", sessionId: "SID", auto: true });
const tClaudeSafeRespawn = buildRespawnTarget({ harness: "claude", cwd: "/tmp", name: "w", promptPath: "/p.md", prompt: "p", sessionId: "SID", auto: false });
check("claude env: respawn flags follow auto", tClaudeAutoRespawn.args.includes("--dangerously-skip-permissions") && tClaudeAutoRespawn.args.includes("--resume") && !tClaudeSafeRespawn.args.includes("--dangerously-skip-permissions") && tClaudeSafeRespawn.args.includes("--resume"));

// ------------------------------------------------------- init adapters
const mkproj = () => {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), "cb-proj-"));
  const e = { ...process.env };
  delete e.CREWBUS_DIR;
  delete e.CREWBUS_AGENT;
  return { p, e };
};

const full = mkproj();
run(["cli", "init", "--harness", "claude,codex,antigravity,grok,cursor"], full.e, full.p);
for (const f of [".claude/settings.json", ".codex/hooks.json", ".agents/hooks.json", ".agents/mcp_config.json", ".mcp.json", ".grok/hooks/crewbus.json", ".cursor/hooks.json", ".cursor/mcp.json", "AGENTS.md"]) {
  check(`init: writes ${f}`, fs.existsSync(path.join(full.p, f)));
}
const claudeHooks = JSON.parse(fs.readFileSync(path.join(full.p, ".claude", "settings.json"), "utf8"));
check("init: claude SessionStart+Stop", !!claudeHooks.hooks.SessionStart && !!claudeHooks.hooks.Stop);
const claudeWaiter = (claudeHooks.hooks.PostToolUse || []).flatMap((g) => g.hooks || []).find((h) => String(h.command || "").includes("crewbus-hook") && String(h.command || "").includes(" wait "));
check("init: claude PostToolUse asyncRewake waiter", !!claudeWaiter && claudeWaiter.asyncRewake === true && claudeWaiter.timeout === 150);
check("init: claude SessionStart waiter", (claudeHooks.hooks.SessionStart || []).flatMap((g) => g.hooks || []).some((h) => String(h.command || "").includes(" wait ")));
const agHooks = JSON.parse(fs.readFileSync(path.join(full.p, ".agents", "hooks.json"), "utf8"));
check("init: antigravity keyed flat Stop+PreInvocation", Array.isArray(agHooks["crewbus-dm"].Stop) && agHooks["crewbus-dm"].Stop.some((h) => h && h.type === "command" && String(h.command || "").includes("crewbus-hook") && !h.hooks) && Array.isArray(agHooks["crewbus-dm"].PreInvocation) && agHooks["crewbus-dm"].PreInvocation.some((h) => h && h.type === "command" && String(h.command || "").includes("crewbus-hook")));
const grokHooks = JSON.parse(fs.readFileSync(path.join(full.p, ".grok", "hooks", "crewbus.json"), "utf8"));
check("init: grok SessionStart+Stop+PostToolUse", !!grokHooks.hooks.SessionStart && !!grokHooks.hooks.Stop && !!grokHooks.hooks.PostToolUse);
check("init: grok inbox skill", fs.existsSync(path.join(full.p, ".grok", "skills", "crewbus-inbox", "SKILL.md")));
const curHooks = JSON.parse(fs.readFileSync(path.join(full.p, ".cursor", "hooks.json"), "utf8"));
check("init: cursor flat hooks", curHooks.version === 1 && Array.isArray(curHooks.hooks.sessionStart) && Array.isArray(curHooks.hooks.stop));
const curMcp = JSON.parse(fs.readFileSync(path.join(full.p, ".cursor", "mcp.json"), "utf8"));
check("init: cursor MCP server", !!(curMcp.mcpServers && curMcp.mcpServers.crewbus && curMcp.mcpServers.crewbus.command));
check("init: board.json records harnesses", JSON.parse(fs.readFileSync(path.join(full.p, ".crewbus", "board.json"), "utf8")).harnesses.length === 5);
const md = fs.readFileSync(path.join(full.p, "AGENTS.md"), "utf8");
check("init: AGENTS harness notes", md.includes("crewbus:harness:claude") && md.includes("crewbus:harness:grok"));
// idempotent re-init, preserves user hooks
const before = fs.readFileSync(path.join(full.p, ".claude", "settings.json"), "utf8");
const beforeCur = fs.readFileSync(path.join(full.p, ".cursor", "hooks.json"), "utf8");
const beforeGrok = fs.readFileSync(path.join(full.p, ".grok", "hooks", "crewbus.json"), "utf8");
const beforeSkill = fs.readFileSync(path.join(full.p, ".grok", "skills", "crewbus-inbox", "SKILL.md"), "utf8");
run(["cli", "init", "--harness", "claude,codex,antigravity,grok,cursor"], full.e, full.p);
check("init: re-run byte-identical cursor hooks", fs.readFileSync(path.join(full.p, ".cursor", "hooks.json"), "utf8") === beforeCur);
check("init: re-run byte-identical hooks", fs.readFileSync(path.join(full.p, ".claude", "settings.json"), "utf8") === before);
check("init: re-run byte-identical grok hooks", fs.readFileSync(path.join(full.p, ".grok", "hooks", "crewbus.json"), "utf8") === beforeGrok);
check("init: re-run keeps grok skill", fs.readFileSync(path.join(full.p, ".grok", "skills", "crewbus-inbox", "SKILL.md"), "utf8") === beforeSkill);
fs.writeFileSync(path.join(full.p, ".claude", "settings.json"), JSON.stringify({ hooks: { ...claudeHooks.hooks, PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "prettier" }] }, ...(claudeHooks.hooks.PostToolUse || [])] } }));
run(["cli", "init", "--harness", "claude"], full.e, full.p);
const merged = JSON.parse(fs.readFileSync(path.join(full.p, ".claude", "settings.json"), "utf8"));
const mergedCmds = (merged.hooks.PostToolUse || []).flatMap((g) => g.hooks || []).map((h) => h.command || "");
check("init: preserves user hooks", !!merged.hooks.Stop && mergedCmds.some((c) => c === "prettier") && mergedCmds.some((c) => c.includes("crewbus-hook") && c.includes(" wait ")));
fs.rmSync(full.p, { recursive: true, force: true });

// auto-detect: .agents marker -> antigravity only
const det = mkproj();
fs.mkdirSync(path.join(det.p, ".agents"), { recursive: true });
const detOut = run(["cli", "init"], det.e, det.p);
check("init: auto-detects antigravity", detOut.includes("Detected harness markers: antigravity") && fs.existsSync(path.join(det.p, ".agents", "hooks.json")));
check("init: no opencode files when not detected", !fs.existsSync(path.join(det.p, ".opencode")));
fs.rmSync(det.p, { recursive: true, force: true });

// qwen init adapter
const qproj = mkproj();
run(["cli", "init", "--harness", "qwen"], qproj.e, qproj.p);
check("init: writes .qwen/settings.json", fs.existsSync(path.join(qproj.p, ".qwen", "settings.json")));
const qSettings = JSON.parse(fs.readFileSync(path.join(qproj.p, ".qwen", "settings.json"), "utf8"));
check("init: qwen SessionStart+Stop", !!qSettings.hooks.SessionStart && !!qSettings.hooks.Stop);
check("init: qwen PostCompact hook", Array.isArray(qSettings.hooks.PostCompact) && qSettings.hooks.PostCompact.some((g) => g.hooks.some((h) => h.command.includes("compact"))));
check("init: qwen MCP server", !!(qSettings.mcpServers && qSettings.mcpServers.crewbus && qSettings.mcpServers.crewbus.command));
check("init: qwen pre-approvals", Array.isArray(qSettings.permissions.allow) && qSettings.permissions.allow.includes("mcp__crewbus__*"));
const beforeQ = fs.readFileSync(path.join(qproj.p, ".qwen", "settings.json"), "utf8");
run(["cli", "init", "--harness", "qwen"], qproj.e, qproj.p);
check("init: re-run byte-identical qwen settings", fs.readFileSync(path.join(qproj.p, ".qwen", "settings.json"), "utf8") === beforeQ);
fs.rmSync(qproj.p, { recursive: true, force: true });

// auto-detect: .qwen marker -> qwen
const qdet = mkproj();
fs.mkdirSync(path.join(qdet.p, ".qwen"), { recursive: true });
const qdetOut = run(["cli", "init"], qdet.e, qdet.p);
check("init: auto-detects qwen", qdetOut.includes("Detected harness markers: qwen") && fs.existsSync(path.join(qdet.p, ".qwen", "settings.json")));
fs.rmSync(qdet.p, { recursive: true, force: true });

// deepseek init adapter (headless profile: overlay + hooks bridge config)
const dsproj = mkproj();
const dsHome = path.join(dsproj.p, "dsh-home");
dsproj.e.DSH_HOME = dsHome;
const dsShimDir = path.join(dsproj.p, "dsh-bin");
fs.mkdirSync(dsShimDir, { recursive: true });
const writeDshShim = (version) => {
  if (process.platform === "win32") fs.writeFileSync(path.join(dsShimDir, "dsh.cmd"), `@echo off\r\necho dsh ${version}\r\n`);
  else {
    const shim = path.join(dsShimDir, "dsh");
    fs.writeFileSync(shim, `#!/bin/sh\necho "dsh ${version}"\n`);
    fs.chmodSync(shim, 0o755);
  }
};
writeDshShim("0.3.0-rc.3");
const dsPathKey = Object.keys(dsproj.e).find((k) => k.toLowerCase() === "path") || "PATH";
const dsDocEnv = { ...dsproj.e, [dsPathKey]: `${dsShimDir}${path.delimiter}${dsproj.e[dsPathKey] || ""}` };
run(["cli", "init", "--harness", "deepseek"], dsproj.e, dsproj.p);
const dsHooksFile = path.join(dsproj.p, ".dsh", "crewbus-hooks.json");
const dsOverlayFile = path.join(dsproj.p, ".dsh", "crewbus.overlay.yml");
check("init: deepseek writes hooks config + overlay", fs.existsSync(dsHooksFile) && fs.existsSync(dsOverlayFile));
const dsHookDoc = JSON.parse(fs.readFileSync(dsHooksFile, "utf8"));
const dsStartCmd = (dsHookDoc.hooks.SessionStart || []).flatMap((g) => g.hooks || []).map((h) => String(h.command || "")).join(" ");
const dsStopCmd = (dsHookDoc.hooks.Stop || []).flatMap((g) => g.hooks || []).map((h) => String(h.command || "")).join(" ");
check("init: deepseek SessionStart uses JSON style", dsStartCmd.includes("crewbus-hook") && dsStartCmd.includes("session-start --style deepseek"));
check("init: deepseek Stop polls deepseek style", dsStopCmd.includes("crewbus-hook") && dsStopCmd.includes("poll --style deepseek"));
check("init: deepseek has no PostCompact hook", !dsHookDoc.hooks.PostCompact);
const dsOverlay = fs.readFileSync(dsOverlayFile, "utf8");
check("init: deepseek overlay is crewbus-managed insert", dsOverlay.startsWith("# crewbus-managed overlay") && dsOverlay.includes("- insert:"));
const dsProjPaths = [...new Set([dsproj.p, fs.realpathSync(dsproj.p)])];
check("init: deepseek overlay hooks bridge row", dsOverlay.includes("@deepseek-ai/dsh-hooks-claude-code") && dsProjPaths.some((p) => dsOverlay.includes(`configPath: ${JSON.stringify(path.join(p, ".dsh", "crewbus-hooks.json"))}`)) && dsProjPaths.some((p) => dsOverlay.includes(`projectDir: ${JSON.stringify(p)}`)));
check("init: deepseek overlay MCP row", dsOverlay.includes("@deepseek-ai/dsh-mcp-client") && dsOverlay.includes("serverName: crewbus") && dsOverlay.includes(`- ${JSON.stringify(MCP.replace(/\\/g, "/"))}`) && dsOverlay.includes("failOnStartupError: true") && dsOverlay.includes("enabled: false"));
check("init: deepseek writes no permission allowlist", !fs.existsSync(path.join(dsproj.p, ".dsh", "settings.json")));
check("init: deepseek project overlay resolves", deepSeekProjectOverlayPath(dsproj.p, dsRoot) === dsOverlayFile);
const beforeDsHooks = fs.readFileSync(dsHooksFile, "utf8");
const beforeDsOverlay = fs.readFileSync(dsOverlayFile, "utf8");
run(["cli", "init", "--harness", "deepseek"], dsproj.e, dsproj.p);
check("init: re-run byte-identical deepseek hooks", fs.readFileSync(dsHooksFile, "utf8") === beforeDsHooks);
check("init: re-run byte-identical deepseek overlay", fs.readFileSync(dsOverlayFile, "utf8") === beforeDsOverlay);
const dsDocOut = run(["cli", "doctor"], dsDocEnv, dsproj.p);
check("doctor: deepseek hooks + overlay ok", dsDocOut.includes("ok    deepseek hooks .dsh/crewbus-hooks.json") && dsDocOut.includes("ok    deepseek overlay .dsh/crewbus.overlay.yml"));
check("doctor: deepseek bridge profile missing warning", dsDocOut.includes("warn  deepseek hooks bridge missing in profile") && dsDocOut.includes("dsh plugin --profile headless add @deepseek-ai/dsh-hooks-claude-code@0.3.0-rc.3 @deepseek-ai/dsh-hook-protocol@0.3.0-rc.3"));
check("doctor: deepseek version ok", dsDocOut.includes("info  deepseek dsh 0.3.0-rc.3"));
const dsBridgeRoot = path.join(dsHome, "profiles", "headless", "node_modules", "@deepseek-ai");
for (const pkgName of ["dsh-hooks-claude-code", "dsh-hook-protocol"]) {
  const pkgDir = path.join(dsBridgeRoot, pkgName);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: `@deepseek-ai/${pkgName}`, version: "0.3.0-rc.3" }));
}
const dsDocBridgeOut = run(["cli", "doctor"], dsDocEnv, dsproj.p);
check("doctor: deepseek bridge profile packages ok", dsDocBridgeOut.includes("ok    deepseek hooks bridge profile packages @deepseek-ai/dsh-hooks-claude-code@0.3.0-rc.3, @deepseek-ai/dsh-hook-protocol@0.3.0-rc.3"));
fs.writeFileSync(path.join(dsBridgeRoot, "dsh-hook-protocol", "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-hook-protocol", version: "0.3.0-rc.4" }));
writeDshShim("0.3.0-rc.4");
const dsDocDriftOut = run(["cli", "doctor"], dsDocEnv, dsproj.p);
check("doctor: deepseek bridge drift warning", dsDocDriftOut.includes("warn  deepseek hooks bridge packages differ from tested 0.3.0-rc.3: @deepseek-ai/dsh-hook-protocol@0.3.0-rc.4"));
check("doctor: deepseek version drift warning", dsDocDriftOut.includes("warn  deepseek dsh version 0.3.0-rc.4 is untested (verified against 0.3.0-rc.3)"));
fs.rmSync(dsproj.p, { recursive: true, force: true });

// auto-detect: .dsh marker -> deepseek
const dsdet = mkproj();
fs.mkdirSync(path.join(dsdet.p, ".dsh"), { recursive: true });
const dsdetOut = run(["cli", "init"], dsdet.e, dsdet.p);
check("init: auto-detects deepseek", dsdetOut.includes("Detected harness markers: deepseek") && fs.existsSync(path.join(dsdet.p, ".dsh", "crewbus.overlay.yml")));
fs.rmSync(dsdet.p, { recursive: true, force: true });


// legacy default: no markers -> opencode
const leg = mkproj();
run(["cli", "init"], leg.e, leg.p);
check("init: legacy default installs opencode", fs.existsSync(path.join(leg.p, ".opencode", "tools", "dm-send.js")));
fs.rmSync(leg.p, { recursive: true, force: true });

// --portable: PATH-based MCP entries for global installs
const port = mkproj();
run(["cli", "init", "--harness", "claude,codex", "--portable"], port.e, port.p);
check(
  "init: --portable writes binary MCP entry",
  JSON.parse(fs.readFileSync(path.join(port.p, ".mcp.json"), "utf8")).mcpServers.crewbus.command === "crewbus-mcp"
);
fs.rmSync(port.p, { recursive: true, force: true });

// claude-plugin bundle: marketplace-ready, PATH-based (no absolute paths)
const plugDir = path.join(HERE, "..", "claude-plugin");
const plugJson = JSON.parse(fs.readFileSync(path.join(plugDir, ".claude-plugin", "plugin.json"), "utf8"));
check("plugin: manifest name/version", plugJson.name === "crewbus" && !!plugJson.version);
const plugHooks = JSON.parse(fs.readFileSync(path.join(plugDir, "hooks", "hooks.json"), "utf8"));
check("plugin: hooks events", !!plugHooks.hooks.SessionStart && !!plugHooks.hooks.Stop && !!plugHooks.hooks.PostToolUse);
const plugWaiters = ["SessionStart", "PostToolUse"].every((ev) =>
  (plugHooks.hooks[ev] || []).flatMap((g) => g.hooks || []).some((h) => h.asyncRewake === true && String(h.command || "").includes("crewbus-hook wait"))
);
check("plugin: asyncRewake waiters", plugWaiters);
const plugCmds = ["SessionStart", "Stop", "PostToolUse"].flatMap((ev) => (plugHooks.hooks[ev] || []).flatMap((g) => g.hooks || []).map((h) => h.command || ""));
check("plugin: no absolute paths", plugCmds.length > 0 && plugCmds.every((c) => !path.isAbsolute(c) && !c.includes("C:/") && !c.startsWith("/")));
const plugMcp = JSON.parse(fs.readFileSync(path.join(plugDir, ".mcp.json"), "utf8"));
check("plugin: MCP server", !!(plugMcp.mcpServers && plugMcp.mcpServers.crewbus && plugMcp.mcpServers.crewbus.command));
check("plugin: skill", fs.existsSync(path.join(plugDir, "skills", "crewbus", "SKILL.md")));

// respawn e2e (opencode harness — real processes)
const rsp = mkproj();
run(["cli", "init", "--harness", "opencode"], rsp.e, rsp.p);
run(["cli", "orchestrator", "init"], rsp.e, rsp.p);
run(["cli", "register", "--from", "work1"], rsp.e, rsp.p);
run(["cli", "spawn", "--harness", "opencode", "--to", "rs1", "--model", "m1", "--reasoning", "high", "--body", "sleep brief"], rsp.e, rsp.p);
const rs1Doc = JSON.parse(fs.readFileSync(path.join(rsp.p, ".crewbus", "worker-sessions", "rs1.json"), "utf8"));
check("respawn: spawn records model + reasoning", rs1Doc.model === "m1" && rs1Doc.reasoning === "high");
rs1Doc.harnessSessionId = "ses-12345";
rs1Doc.idSource = "test";
fs.writeFileSync(path.join(rsp.p, ".crewbus", "worker-sessions", "rs1.json"), JSON.stringify(rs1Doc));
const mustFail = (label, args) => {
  let bad = false;
  try {
    run(["cli", ...args], rsp.e, rsp.p);
  } catch {
    bad = true;
  }
  check(label, bad);
};
mustFail("respawn: refuses live worker", ["respawn", "--from", "orchestrator", "--to", "rs1"]);
mustFail("respawn: worker role refused", ["respawn", "--from", "work1", "--to", "rs1"]);
mustFail("respawn: unknown worker refused", ["respawn", "--from", "orchestrator", "--to", "ghost-rs"]);
mustFail("respawn: multi --to refused", ["respawn", "--from", "orchestrator", "--to", "rs1,rs2"]);
const dryRs = run(["cli", "respawn", "--from", "orchestrator", "--to", "rs1", "--dry-run"], rsp.e, rsp.p);
check("respawn: dry-run previews", dryRs.includes("would respawn rs1") && dryRs.includes("catch-up brief"));
check("respawn: dry-run reuses stored model + reasoning", dryRs.includes("-m m1") && dryRs.includes("--variant high"));
run(["cli", "spawn-kill", "--from", "orchestrator", "--to", "rs1"], rsp.e, rsp.p);
// Simulate a long-lived worker: the recycled-pid guard must not confuse the
// new pid with a stranger just because the original spawn was long ago.
const rs1AgentPath = path.join(rsp.p, ".crewbus", "agents", "rs1.json");
const rs1Agent = JSON.parse(fs.readFileSync(rs1AgentPath, "utf8"));
rs1Agent.spawnedAt = "2020-01-01T00:00:00.000Z";
fs.writeFileSync(rs1AgentPath, JSON.stringify(rs1Agent));
const rs1WsPath = path.join(rsp.p, ".crewbus", "worker-sessions", "rs1.json");
const rs1Ws = JSON.parse(fs.readFileSync(rs1WsPath, "utf8"));
rs1Ws.spawnedAt = "2020-01-01T00:00:00.000Z";
fs.writeFileSync(rs1WsPath, JSON.stringify(rs1Ws));
const r1 = run(["cli", "respawn", "--from", "orchestrator", "--to", "rs1", "--fresh"], rsp.e, rsp.p);
check("respawn: reboots dead worker", r1.includes("respawned rs1") && r1.includes("attempt 1") && r1.includes("fresh boot"));
const rdoc = JSON.parse(fs.readFileSync(rs1WsPath, "utf8"));
check("respawn: binding attempt counted", rdoc.respawnCount === 1 && typeof rdoc.spawnedPid === "number" && !!rdoc.lastRespawnAt);
check("respawn: binding keeps stored model + reasoning", rdoc.model === "m1" && rdoc.reasoning === "high");
check("respawn: worker-session spawnedAt refreshed", Date.parse(rdoc.spawnedAt) > Date.parse("2020-01-01T00:00:00.000Z"));
const rstat = JSON.parse(run(["cli", "spawn-status", "--to", "rs1", "--json"], rsp.e, rsp.p))[0];
check("respawn: status carries respawns", rstat.respawnCount === 1);
check("respawn: live pid is not stale after respawn", rstat.alive === true && rstat.pidStale === false && Date.parse(rstat.spawnedAt) > Date.parse("2020-01-01T00:00:00.000Z"));
run(["cli", "spawn-kill", "--from", "orchestrator", "--to", "rs1"], rsp.e, rsp.p);
const r2 = run(["cli", "respawn", "--from", "orchestrator", "--to", "rs1", "--fresh", "--body", "extra nudge"], rsp.e, rsp.p);
check("respawn: attempt increments", r2.includes("attempt 2"));
// no-id harness worker: crafted binding without a captured session id
fs.writeFileSync(path.join(rsp.p, ".crewbus", "agents", "rs2.json"), JSON.stringify({ name: "rs2", spawnedPid: 999999997, spawnedBy: "boss", briefId: "msg-rs2" }));
fs.writeFileSync(path.join(rsp.p, ".crewbus", "worker-sessions", "rs2.json"), JSON.stringify({ name: "rs2", harness: "claude", spawnedPid: 999999997, briefId: "msg-rs2", logPath: path.join(rsp.p, ".crewbus", "logs", "rs2-x.log") }));
mustFail("respawn: no-id refused with guidance", ["respawn", "--from", "orchestrator", "--to", "rs2"]);
// cleanup: kill sleepers (Windows holds log handles briefly — retry rm)
run(["cli", "spawn-kill", "--from", "orchestrator", "--to", "rs1"], rsp.e, rsp.p);
for (let i = 0; i < 10; i++) {
  try {
    fs.rmSync(rsp.p, { recursive: true, force: true });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}

// presence (item 1: recycled-pid guard)
const meStart = pidStartTime(process.pid);
check("presence: own start time sane", typeof meStart === "number" && meStart > 0 && meStart <= Date.now());
check("presence: dead pid null", pidStartTime(999999999) === null);
check("presence: invalid null", pidStartTime(0) === null && pidStartTime(-1) === null && pidStartTime("x") === null);
check("presence: etime mm:ss", parsePsEtime("10:23") === 623000);
check("presence: etime hh:mm:ss", parsePsEtime("02:03:04") === 7384000);
check("presence: etime dd-hh:mm:ss", parsePsEtime("1-02:03:04") === 93784000);
check("presence: etime junk null", parsePsEtime("bogus") === null && parsePsEtime("") === null);
const pv = mkproj();
run(["cli", "init", "--harness", "opencode"], pv.e, pv.p);
run(["cli", "orchestrator", "init"], pv.e, pv.p);
run(["cli", "spawn", "--harness", "opencode", "--to", "pv1", "--body", "presence probe"], pv.e, pv.p);
const pvLive = JSON.parse(run(["cli", "spawn-status", "--to", "pv1", "--json"], pv.e, pv.p))[0];
check("presence: live worker verified", pvLive.alive === true && pvLive.aliveVerified === true);
run(["cli", "spawn-kill", "--from", "orchestrator", "--to", "pv1"], pv.e, pv.p);
const pvDead = JSON.parse(run(["cli", "spawn-status", "--to", "pv1", "--json"], pv.e, pv.p))[0];
check("presence: dead worker unverified", pvDead.alive === false && pvDead.aliveVerified === null);
for (let i = 0; i < 10; i++) {
  try {
    fs.rmSync(pv.p, { recursive: true, force: true });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}

// checkpoints (item 3: flagged thread replies, progress not work)
const cpj = mkproj();
run(["cli", "init", "--harness", "opencode"], cpj.e, cpj.p);
run(["cli", "register", "--from", "cplead"], cpj.e, cpj.p);
run(["cli", "register", "--from", "cpw"], cpj.e, cpj.p);
const cpBrief = run(["cli", "send", "--from", "cpw", "--to", "cplead", "--body", "work brief"], cpj.e, cpj.p).match(/sent (\S+) ->/)[1];
run(["cli", "send", "--from", "cpw", "--to", "cplead", "--reply", cpBrief, "--checkpoint", "--body", "done X / next Y"], cpj.e, cpj.p);
const cpInbox = JSON.parse(run(["cli", "inbox", "--from", "cplead", "--json"], cpj.e, cpj.p));
check("checkpoint: stored flag", cpInbox.some((m) => m.replyTo === cpBrief && m.checkpoint === true));
check("checkpoint: labeled in text", run(["cli", "inbox", "--from", "cplead"], cpj.e, cpj.p).includes("checkpoint: progress"));
check("checkpoint: digest labeled", run(["cli", "inbox", "--from", "cplead", "--digest"], cpj.e, cpj.p).includes("[checkpoint]"));
const cpUnacked = run(["cli", "inbox", "--from", "cplead", "--unacked"], cpj.e, cpj.p);
check("checkpoint: unacked excludes", cpUnacked.includes("work brief") && !cpUnacked.includes("done X"));
await new Promise((r) => setTimeout(r, 1100));
const cpStale = run(["cli", "ack", "--from", "cplead", "--timeout", "1s"], cpj.e, cpj.p);
check("checkpoint: ack-timeout excludes", cpStale.includes("1 message(s)") && cpStale.includes(cpBrief) && !cpStale.includes("done X"));
check("checkpoint: thread shows", run(["cli", "thread", "--id", cpBrief], cpj.e, cpj.p).includes("done X"));
check("checkpoint: prompt discipline", buildSpawnPrompt({ name: "w", from: "lead", body: "b", replyId: "msg-1", cwd: "/tmp", root: "/tmp/.crewbus" }).includes("--checkpoint"));
// --- crew context roster block (multi-group collaboration) ---
const crewGroups = [
  { name: "camera", members: ["cam-1", "cam-2", "cam-3"] },
  { name: "gps", members: ["gps-1", "gps-2", "gps-3"] },
];
const crewA = buildCrewContext({ name: "cam-1", from: "lead", subject: "brief: camera lane", groups: crewGroups, myGroups: ["camera"] });
check("crew: names my group + members", crewA.some((l) => l.includes("camera (cam-1,cam-2,cam-3)")));
check("crew: names other group + members", crewA.some((l) => l.includes("gps (gps-1,gps-2,gps-3)")));
check("crew: points at other group channels", crewA.some((l) => l.includes("grp-gps")));
check("crew: peer-DM norm uses own name, lead only for approvals", crewA.some((l) => l.includes("crewbus send --from cam-1 --to-group") && l.includes("approvals")));
check("crew: channel reads free, posts are orchestrator-only", crewA.some((l) => l.includes("channel tail") && l.includes("orchestrator-only")));
check("crew: boot habit names discovery commands", crewA.some((l) => l.includes("crewbus agents") && l.includes("crewbus group list")));
const crewPrompt = buildSpawnPrompt({ name: "cam-1", from: "lead", subject: "brief: camera lane", body: "b", replyId: "msg-1", cwd: "/tmp", root: "/tmp/.crewbus", crew: crewA });
check("crew: prompt renders block under Crew:", crewPrompt.includes("Crew:") && crewPrompt.includes("your group(s): camera"));
const crewSolo = buildCrewContext({ name: "w", from: "lead", groups: [], myGroups: [] });
check("crew: solo lane invites agents discovery", crewSolo.some((l) => l.includes("crewbus agents")));
const crewBare = buildSpawnPrompt({ name: "w", from: "lead", body: "b", replyId: "msg-1", cwd: "/tmp", root: "/tmp/.crewbus" });
check("crew: absent without crew (backward compatible)", !crewBare.includes("Crew:"));
// task-scoped rosters: off-task groups collapse to a count, never enumerated
const crewOff = buildCrewContext({ name: "cam-1", from: "lead", subject: "brief: camera lane", groups: [{ name: "camera", members: ["cam-1"] }], myGroups: ["camera"], offTask: 2 });
check("crew: off-task groups collapse to a count", crewOff.some((l) => l.includes("2 other groups")) && !crewOff.some((l) => l.includes("gps")));
const crewSoloOff = buildCrewContext({ name: "w", from: "lead", groups: [], myGroups: [], offTask: 3 });
check("crew: solo lane sees off-task count, no names", crewSoloOff.some((l) => l.includes("3 other groups")));
check("crew: sibling lanes still enumerated", crewA.some((l) => l.includes("gps (gps-1,gps-2,gps-3)")));
// --- agent-doc merge: writers start from prev, never enumerate (review P0) ---
const mgPrev = { name: "w", spawnedPid: 99, spawnedBy: "lead", briefId: "b", role: "worker", tokenHash: "h", salt: "s" };
const mgOut = mergeAgentDoc(mgPrev, { name: "w", lastSeen: "now" });
check("merge: preserves untouched fields", mgOut.spawnedPid === 99 && mgOut.role === "worker" && mgOut.tokenHash === "h" && mgOut.spawnedBy === "lead");
check("merge: patch wins, undefined clears", mergeAgentDoc(mgPrev, { role: "lead" }).role === "lead" && !("spawnedPid" in mergeAgentDoc(mgPrev, { spawnedPid: undefined })));
check("merge: never mutates prev", mgPrev.spawnedPid === 99 && mgPrev.role === "worker");
// register mint preserves spawn metadata (spawned workers hit this path)
const regB = fs.mkdtempSync(path.join(os.tmpdir(), "cb-reg-"));
const regEnv = { ...process.env, CREWBUS_DIR: path.join(regB, ".crewbus") };
fs.mkdirSync(path.join(regB, ".crewbus", "agents"), { recursive: true });
fs.writeFileSync(path.join(regB, ".crewbus", "agents", "rw.json"), JSON.stringify({ name: "rw", firstSeen: "2026-01-01T00:00:00.000Z", lastSeen: "2026-01-01T00:00:00.000Z", spawnedPid: 4243, spawnedBy: "rlead", briefId: "b-9", spawnedLifetime: "persistent", spawnedHarness: "opencode" }));
run(["cli", "register", "--from", "rw"], regEnv, regB);
const rwDoc = JSON.parse(fs.readFileSync(path.join(regB, ".crewbus", "agents", "rw.json"), "utf8"));
check("register: mint preserves spawn bookkeeping", rwDoc.spawnedPid === 4243 && rwDoc.spawnedBy === "rlead" && rwDoc.briefId === "b-9");
check("register: mint preserves lifetime + harness", rwDoc.spawnedLifetime === "persistent" && rwDoc.spawnedHarness === "opencode");
check("register: mint assigns role + token", typeof rwDoc.role === "string" && !!rwDoc.tokenHash);
fs.rmSync(regB, { recursive: true, force: true });
// --- presence is liveness, not heartbeat freshness (review P0) ---
const presB = fs.mkdtempSync(path.join(os.tmpdir(), "cb-pres-"));
const presRoot = path.join(presB, ".crewbus");
const presD = ensureBoard(presRoot);
const nowIso = new Date().toISOString();
fs.writeFileSync(path.join(presRoot, "agents", "live.json"), JSON.stringify({ name: "live", firstSeen: nowIso, lastSeen: nowIso, spawnedPid: process.pid }));
fs.writeFileSync(path.join(presRoot, "agents", "dead.json"), JSON.stringify({ name: "dead", firstSeen: nowIso, lastSeen: nowIso, spawnedPid: 999999991 }));
fs.writeFileSync(path.join(presRoot, "agents", "human.json"), JSON.stringify({ name: "human", firstSeen: nowIso, lastSeen: nowIso }));
const presByName = new Map(boardSnapshot(presD, 300).agents.map((a) => [a.name, a]));
check("presence: live pid reads active", presByName.get("live").active === true);
check("presence: dead pid reads stale despite fresh lastSeen", presByName.get("dead").active === false);
check("presence: pid-less fresh agent reads active", presByName.get("human").active === true);
fs.rmSync(presB, { recursive: true, force: true });
// --- doctor dead-man scan: informational, never FAIL (review P1) ---
const docB = fs.mkdtempSync(path.join(os.tmpdir(), "cb-docdead-"));
const docEnv = { ...process.env, CREWBUS_DIR: path.join(docB, ".crewbus") };
delete docEnv.CREWBUS_AGENT;
fs.mkdirSync(path.join(docB, ".crewbus", "agents"), { recursive: true });
fs.writeFileSync(path.join(docB, ".crewbus", "agents", "dw.json"), JSON.stringify({ name: "dw", firstSeen: "2026-01-01T00:00:00.000Z", lastSeen: "2026-01-01T00:00:00.000Z", spawnedPid: 999999992, spawnedBy: "dlead", briefId: "b-dw" }));
let docOut = "";
try {
  docOut = run(["cli", "doctor"], docEnv, docB);
} catch (e) {
  docOut = String((e.stdout || "") + (e.stderr || ""));
}
check("doctor: dead-man flags exit-without-reply", docOut.includes("dead-man: dw exited with no reply"));
check("doctor: dead-man stays informational", !/FAIL  dead-man/.test(docOut));
fs.rmSync(docB, { recursive: true, force: true });
// --- whitespace-tolerant group lists (review P1: pwsh space-rejoin) ---
const grpB = fs.mkdtempSync(path.join(os.tmpdir(), "cb-grp-"));
const grpEnv = { ...process.env, CREWBUS_DIR: path.join(grpB, ".crewbus") };
run(["cli", "group", "create", "ws", "--add", "ws-1 ws-2"], grpEnv, grpB);
const wsDoc = JSON.parse(fs.readFileSync(path.join(grpB, ".crewbus", "groups", "ws.json"), "utf8"));
check("groups: space-joined --add parses as several members", wsDoc.members.length === 2 && wsDoc.members.includes("ws-1") && wsDoc.members.includes("ws-2"));
fs.rmSync(grpB, { recursive: true, force: true });
// spawn-status reply detection ignores checkpoints (lib-level, no binary needed)
const cpD = ensureBoard(path.join(cpj.p, ".crewbus"));
fs.writeFileSync(path.join(cpj.p, ".crewbus", "agents", "cpw2.json"), JSON.stringify({ name: "cpw2", spawnedPid: 999999995, spawnedBy: "cplead", briefId: "b-ck" }));
run(["cli", "send", "--from", "cpw2", "--to", "cplead", "--reply", "b-ck", "--checkpoint", "--body", "still working"], cpj.e, cpj.p);
check("checkpoint: no false reply", workerStatus(cpD, "cpw2", 5).reply === null);
run(["cli", "send", "--from", "cpw2", "--to", "cplead", "--reply", "b-ck", "--body", "final summary"], cpj.e, cpj.p);
check("checkpoint: real reply detected", (workerStatus(cpD, "cpw2", 5).reply || {}).head.includes("final summary"));
for (let i = 0; i < 10; i++) {
  try {
    fs.rmSync(cpj.p, { recursive: true, force: true });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}
// MCP: dm_send checkpoint + unacked exclusion + label (dedicated server —
// the top-level one is killed after the MCP section)
const cpMcpBoard = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cpmcp-"));
const cpSrv = spawn("node", [MCP], { env: { ...process.env, CREWBUS_DIR: cpMcpBoard }, stdio: ["pipe", "pipe", "inherit"] });
let cpBuf = "";
const cpPending = [];
cpSrv.stdout.on("data", (d) => {
  cpBuf += d.toString();
  let i;
  while ((i = cpBuf.indexOf("\n")) !== -1) {
    const line = cpBuf.slice(0, i).trim();
    cpBuf = cpBuf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const w = cpPending.find((p) => p.id === msg.id);
    if (w) {
      cpPending.splice(cpPending.indexOf(w), 1);
      w.res(msg);
    }
  }
});
let cpId = 1;
const cpReq = (method, params) =>
  new Promise((res) => {
    const id = cpId++;
    cpPending.push({ id, res });
    cpSrv.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
await cpReq("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
const eveReg = await cpReq("tools/call", { name: "dm_register", arguments: { agent: "eve" } });
const eveTok = eveReg.result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1];
const aliceReg = await cpReq("tools/call", { name: "dm_register", arguments: { agent: "alice" } });
const cpAliceTok = aliceReg.result.content[0].text.match(/token (abt-[0-9a-f]+)/)[1];
await cpReq("tools/call", { name: "dm_send", arguments: { from: "alice", to: "eve", body: "eve brief", token: cpAliceTok } });
const mcpCk = await cpReq("tools/call", { name: "dm_send", arguments: { from: "alice", to: "eve", body: "eve progress", checkpoint: true, token: cpAliceTok } });
check("checkpoint: mcp send ok", /sent \S+ -> eve/.test(mcpCk.result.content[0].text));
const eveUnacked = await cpReq("tools/call", { name: "dm_inbox", arguments: { agent: "eve", token: eveTok, unacked: true } });
check("checkpoint: mcp unacked excludes", eveUnacked.result.content[0].text.includes("eve brief") && !eveUnacked.result.content[0].text.includes("eve progress"));
const eveFull = await cpReq("tools/call", { name: "dm_inbox", arguments: { agent: "eve", token: eveTok } });
check("checkpoint: mcp labeled", eveFull.result.content[0].text.includes("[checkpoint: progress"));
cpSrv.kill();
for (let i = 0; i < 10; i++) {
  try {
    fs.rmSync(cpMcpBoard, { recursive: true, force: true });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}

// pool resume (supervisor re-attach) + reconcile wiring
const pl = mkproj();
run(["cli", "init", "--harness", "opencode"], pl.e, pl.p);
const plBossTok = run(["cli", "orchestrator", "init"], pl.e, pl.p).match(/token (abt-[0-9a-f]+)/)[1];
const supEnv = { ...pl.e, CREWBUS_TOKEN: plBossTok };
const bgCli = (args, outName) => {
  const fd = fs.openSync(path.join(pl.p, outName), "a");
  const child = spawn("node", [CLI, ...args], { env: supEnv, cwd: pl.p, stdio: ["ignore", fd, fd], detached: true });
  child.unref();
  return { child, fd, outName };
};
const waitForLog = async (name, needle, tries = 40) => {
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      if (fs.readFileSync(path.join(pl.p, name), "utf8").includes(needle)) return true;
    } catch {}
  }
  return false;
};
const stopBg = (h) => {
  try { h.child.kill(); } catch {}
  try { fs.closeSync(h.fd); } catch {}
};
const readPoolState = (id) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(pl.p, ".crewbus", "pool-state", id + ".json"), "utf8"));
  } catch {
    return null;
  }
};
const waitPoolState = async (id, pred, tries = 120) => {
  for (let i = 0; i < tries; i++) {
    const st = readPoolState(id);
    if (st && pred(st)) return st;
    await new Promise((r) => setTimeout(r, 500));
  }
  return readPoolState(id);
};
const waitPoolFile = async (exclude = [], tries = 60) => {
  for (let i = 0; i < tries; i++) {
    const files = fs.readdirSync(path.join(pl.p, ".crewbus", "pool-state")).filter((f) => f.endsWith(".json") && !exclude.includes(f));
    if (files.length > 0) return files[0].replace(/\.json$/, "");
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
};
// Pool A (schema): background supervisor boots 60s sleepers so the pool is
// still mid-run when read — instant-exit workers would already be finished
// on fast boxes (and linger ~60s on Windows detached shells), making any
// mid-run snapshot assertion platform-flaky either way.
const supA = bgCli(["pool", "--from", "orchestrator", "--count", "3", "--pool-size", "2", "--harness", "opencode", "--prefix", "plw", "--model", "m1,m2", "--reasoning", "low,high", "--body", "pool brief", "--json"], "supA.log");
const poolId = await waitPoolFile();
check("pool: one state file", !!poolId);
const poolFiles = poolId ? [poolId + ".json"] : [];
const pst = await waitPoolState(poolId, (st) => st.launched === 2);
check("pool: resumable schema", !!pst && Array.isArray(pst.queue) && pst.queue.length === 3 && pst.cursor === 2 && pst.idByName && Object.keys(pst.idByName).length === 3 && !!pst.spawnOpts && pst.body === "pool brief");
check("pool: results carry prompt", !!pst && (pst.results || []).every((r) => r.error || r.promptPath));
check("pool: launched pair", !!pst && pst.launched === 2);
check("pool: state persists model + reasoning lists", !!pst && JSON.stringify(pst.spawnOpts.models) === JSON.stringify(["m1", "m2"]) && JSON.stringify(pst.spawnOpts.reasonings) === JSON.stringify(["low", "high"]));
const plw1 = JSON.parse(fs.readFileSync(path.join(pl.p, ".crewbus", "worker-sessions", "plw-1.json"), "utf8"));
const plw2 = JSON.parse(fs.readFileSync(path.join(pl.p, ".crewbus", "worker-sessions", "plw-2.json"), "utf8"));
check("pool: workers get cycled model + reasoning", plw1.model === "m1" && plw1.reasoning === "low" && plw2.model === "m2" && plw2.reasoning === "high");
stopBg(supA);
const plMustFail = (label, args) => {
  let bad = false;
  try {
    run(["cli", ...args], pl.e, pl.p);
  } catch {
    bad = true;
  }
  check(label, bad);
};
plMustFail("pool-resume: unknown refused", ["pool-resume", "--from", "orchestrator", "--id", "pool-nope"]);
fs.writeFileSync(path.join(pl.p, ".crewbus", "pool-state", "legacy.json"), JSON.stringify({ id: "legacy", from: "plboss", total: 1, poolSize: 1, harness: "opencode", done: 0, active: {}, results: [] }));
plMustFail("pool-resume: legacy refused", ["pool-resume", "--from", "orchestrator", "--id", "legacy"]);
fs.rmSync(path.join(pl.p, ".crewbus", "pool-state", "legacy.json"));
// single-flight: crafted live lock refuses a second supervisor
const lockFile = path.join(pl.p, ".crewbus", "locks", crypto.createHash("sha256").update(`pool/${poolId}`).digest("hex").slice(0, 16) + ".json");
fs.mkdirSync(path.join(pl.p, ".crewbus", "locks"), { recursive: true });
fs.writeFileSync(lockFile, JSON.stringify({ scope: `pool/${poolId}`, owner: "someone-else", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() }) + "\n");
plMustFail("pool-resume: locked refused", ["pool-resume", "--from", "orchestrator", "--id", poolId]);
fs.rmSync(lockFile, { force: true });
// Pool B (reconcile-finish): supervisor dies, both replies land, resume
// finishes immediately — no launches, no waiting on exits.
const supB = bgCli(["pool", "--from", "orchestrator", "--count", "2", "--pool-size", "2", "--harness", "opencode", "--prefix", "plq", "--body", "sleep pair"], "supB.log");
const resumeIdB = await waitPoolFile([poolFiles[0]]);
check("pool B: state file appears", !!resumeIdB);
const bBooted = resumeIdB ? await waitPoolState(resumeIdB, (st) => st.launched === 2) : null;
check("pool B: workers booted", !!bBooted);
stopBg(supB);
const qState = JSON.parse(fs.readFileSync(path.join(pl.p, ".crewbus", "pool-state", resumeIdB + ".json"), "utf8"));
for (const w of ["plq-1", "plq-2"]) {
  run(["cli", "register", "--from", w], pl.e, pl.p);
  run(["cli", "send", "--from", w, "--to", "orchestrator", "--reply", qState.idByName[w], "--body", `done ${w}`], pl.e, pl.p);
}
const finOut = run(["cli", "pool-resume", "--from", "orchestrator", "--id", resumeIdB], supEnv, pl.p);
check("pool-resume: replied counted, none relaunched", finOut.includes("already replied") && finOut.includes("done 2"));
const fst = JSON.parse(fs.readFileSync(path.join(pl.p, ".crewbus", "pool-state", resumeIdB + ".json"), "utf8"));
check("pool-resume: finished + lock released", !!fst.finishedAt && fst.done === 2 && fst.results.length === 2 && !fs.existsSync(path.join(pl.p, ".crewbus", "locks", crypto.createHash("sha256").update(`pool/${resumeIdB}`).digest("hex").slice(0, 16) + ".json")));
plMustFail("pool-resume: finished refused", ["pool-resume", "--from", "orchestrator", "--id", resumeIdB]);
// Pool C (adopt + relaunch): supervisor dies with one live worker; resume
// adopts it, then a kill triggers the second boot — all transitions forced,
// no natural-exit waits.
const supC = bgCli(["pool", "--from", "orchestrator", "--count", "2", "--pool-size", "1", "--harness", "opencode", "--prefix", "plr", "--model", "m1,m2", "--reasoning", "low,high", "--body", "sleep crew"], "supC.log");
const resumeId = await waitPoolFile([poolFiles[0], resumeIdB + ".json"]);
check("pool C: state file appears", !!resumeId);
const cBooted = resumeId ? await waitPoolState(resumeId, (st) => st.launched >= 1) : null;
check("pool C: first worker booted", !!cBooted);
stopBg(supC);
const supR = bgCli(["pool-resume", "--from", "orchestrator", "--id", resumeId], "supR.log");
check("pool-resume: adopts live worker", await waitForLog("supR.log", "adopted live plr-1"));
run(["cli", "spawn-kill", "--from", "orchestrator", "--to", "plr-1"], pl.e, pl.p);
check("pool-resume: relaunches after kill", await waitForLog("supR.log", "spawned plr-2"));
const rst = await waitPoolState(resumeId, (st) => st && st.results && st.results.some((r) => r.to === "plr-2"));
stopBg(supR);
check("pool-resume: adopted once, second booted", !!rst && rst.results.filter((r) => r.to === "plr-1").length === 1 && rst.results.filter((r) => r.to === "plr-2").length === 1 && rst.results.some((r) => r.to === "plr-2" && r.resumed === true) && !rst.finishedAt && rst.done === 1);
const plr1Doc = JSON.parse(fs.readFileSync(path.join(pl.p, ".crewbus", "worker-sessions", "plr-1.json"), "utf8"));
const plr2Doc = JSON.parse(fs.readFileSync(path.join(pl.p, ".crewbus", "worker-sessions", "plr-2.json"), "utf8"));
check("pool-resume: relaunch keeps cycled reasoning", plr1Doc.model === "m1" && plr1Doc.reasoning === "low" && plr2Doc.model === "m2" && plr2Doc.reasoning === "high");
check("pool-resume: killed supervisor holds lock", fs.existsSync(path.join(pl.p, ".crewbus", "locks", crypto.createHash("sha256").update(`pool/${resumeId}`).digest("hex").slice(0, 16) + ".json")));
// reconcile: stale pid (live test-process pid + ancient spawn) reads dead
fs.writeFileSync(path.join(pl.p, ".crewbus", "agents", "stalew.json"), JSON.stringify({ name: "stalew", spawnedPid: process.pid, spawnedBy: "plboss", spawnedAt: "2020-01-01T00:00:00.000Z", briefId: "b-s" }));
check("reconcile: isPidStale unit", isPidStale(process.pid, "2020-01-01T00:00:00.000Z") === true && isPidStale(process.pid, new Date().toISOString()) === false && isPidStale(999999999, "2020-01-01T00:00:00.000Z") === false);
const plD = ensureBoard(path.join(pl.p, ".crewbus"));
check("reconcile: stale reads dead", workerStatus(plD, "stalew", 1).alive === false && workerStatus(plD, "stalew", 1).pidStale === true);
check("reconcile: text marks stale", run(["cli", "spawn-status", "--to", "stalew"], pl.e, pl.p).includes("stale pid"));
const plDoc = run(["cli", "doctor"], pl.e, pl.p);
check("reconcile: doctor notes stale, stays healthy", plDoc.includes("stale pids") && plDoc.includes("doctor: healthy"));
run(["cli", "spawn-kill", "--from", "orchestrator", "--to", "plw-1,plw-2,plw-3,plq-1,plq-2,plr-1,plr-2"], pl.e, pl.p);
for (let i = 0; i < 15; i++) {
  try {
    fs.rmSync(pl.p, { recursive: true, force: true });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 200));
  }
}

// self-hosted Claude marketplace: repo root marketplace.json -> ./claude-plugin
const market = JSON.parse(fs.readFileSync(path.join(HERE, "..", ".claude-plugin", "marketplace.json"), "utf8"));
check("marketplace: lists crewbus plugin", market.name === "crewbus" && Array.isArray(market.plugins) && market.plugins.some((p) => p.name === "crewbus" && p.source === "./claude-plugin"));
check("marketplace: source dir resolves", market.plugins.every((p) => fs.existsSync(path.join(HERE, "..", p.source, ".claude-plugin", "plugin.json"))));

// unknown harness fails
const bad = mkproj();
let unknownFails = false;
try {
  run(["cli", "init", "--harness", "wat"], bad.e, bad.p);
} catch {
  unknownFails = true;
}
check("init: unknown harness rejected", unknownFails);
fs.rmSync(bad.p, { recursive: true, force: true });

try { fs.rmSync(shimDir, { recursive: true, force: true }); } catch {}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall harness tests passed");
