import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  advertiseEnv,
  buildPairUrl,
  detectHarnessBinaries,
  formatHarnessMenu,
  isBodyFileRef,
  launchDrivers,
  parseCountChoice,
  parseHarnessChoice,
  parsePermissionChoice,
  parseYesNo,
  probeBinary,
  validateLaunchPlan,
  HARNESS_MODELS,
  getDiscoveredModels,
} from "../bin/lib/launch.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "bin", "crewbus.js");

let failures = 0;
const check = (label, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};

// ---- lib: drivers table ----
check("drivers: 9 entries", launchDrivers().length === 9);
check("drivers: all names", ["opencode", "claude", "codex", "grok", "antigravity", "cursor", "qwen", "deepseek"].every((n) => launchDrivers().some((d) => d.driver === n)));
const dsDriver = launchDrivers().find((d) => d.driver === "deepseek");
check("drivers: deepseek row", dsDriver && dsDriver.binary === "dsh" && dsDriver.briefDelivery === "stdin" && dsDriver.resume === true);

// ---- lib: probe never throws ----
const probe = probeBinary("definitely-not-a-crewbus-binary-xyz", ["--version"]);
check("probe: missing reports found=false", probe.found === false && probe.detail === "not installed");
// probe null binary removed

// ---- lib: detect shape ----
const rows = detectHarnessBinaries();
check("detect: 9 rows", rows.length === 9);
check("detect: rows carry brief+resume", rows.every((r) => r.briefDelivery && typeof r.resume === "boolean"));

// ---- lib: plan validation ----
check("plan: ok minimal", validateLaunchPlan({ harness: "claude", body: "do x" }).ok === true);
check("plan: missing harness fails", validateLaunchPlan({ body: "x" }).ok === false);
check("plan: unknown harness names want-list", validateLaunchPlan({ harness: "nope", body: "x" }).errors.join().includes("unknown harness"));
check("plan: missing body fails", validateLaunchPlan({ harness: "claude", body: " " }).ok === false);
check("plan: body cap 8000", validateLaunchPlan({ harness: "claude", body: "x".repeat(8001) }).ok === false);
check("plan: full needs danger confirm", validateLaunchPlan({ harness: "claude", body: "x", permission: "full" }).ok === false);
check("plan: full ok with confirm", validateLaunchPlan({ harness: "claude", body: "x", permission: "full", iUnderstandDanger: true }).ok === true);
check("plan: full ok with --yes headless", validateLaunchPlan({ harness: "claude", body: "x", permission: "full", yes: true }).ok === true);
check("plan: count>20 warns not fails", (() => { const v = validateLaunchPlan({ harness: "claude", body: "x", count: 25 }); return v.ok === true && v.warnings.length > 0; })());
check("plan: worktree+branch refused", validateLaunchPlan({ harness: "claude", body: "x", worktree: "a", branch: "b" }).ok === false);
check("plan: cursor+full warns no-resume", validateLaunchPlan({ harness: "cursor", body: "x", permission: "full", iUnderstandDanger: true }).warnings.join().includes("cannot resume"));
check("plan: multi-harness array", (() => { const v = validateLaunchPlan({ harnesses: ["claude", "antigravity"], body: "x" }); return v.ok === true && v.plan.harnesses.length === 2 && v.plan.count === 2; })());
check("plan: multi-harness comma string", (() => { const v = validateLaunchPlan({ harness: "claude,grok", body: "x" }); return v.ok === true && v.plan.harnesses.length === 2 && v.plan.harness === "claude,grok"; })());
check("plan: model selection", validateLaunchPlan({ harness: "claude", model: "claude-3-7-sonnet", body: "x" }).plan.model === "claude-3-7-sonnet");
check("plan: reasoning list preserved", (() => { const v = validateLaunchPlan({ harness: "claude", reasoning: "low,high", body: "x", count: 3 }); return v.ok === true && v.plan.reasoning === "low,high" && JSON.stringify(v.plan.reasonings) === JSON.stringify(["low", "high"]); })());
check("plan: workerAutoReasoning preserved", (() => { const v = validateLaunchPlan({ harness: "claude", reasoning: "low,high", workerAutoReasoning: "xhigh", body: "x" }); return v.ok === true && v.plan.workerAutoReasoning === "xhigh"; })());
check("plan: workerAutoReasoning rejects comma list", validateLaunchPlan({ harness: "claude", body: "x", workerAutoReasoning: "low,high" }).ok === false);
check("plan: invalid empty reasoning fails", validateLaunchPlan({ harness: "claude", body: "x", reasoning: "," }).ok === false);
check("plan: reasoning too long fails", validateLaunchPlan({ harness: "claude", body: "x", reasoning: "x".repeat(101) }).ok === false);
check("plan: cursor reasoning without model fails", (() => { const v = validateLaunchPlan({ harness: "cursor", body: "x", reasoning: "high" }); return v.ok === false && v.errors.join().includes("cursor reasoning requires a model"); })());
check("plan: cursor reasoning with model ok", validateLaunchPlan({ harness: "cursor", model: "cursor/grok-4.7", reasoning: "high", body: "x" }).ok === true);
check("plan: cursor reasoning list checks each worker model", validateLaunchPlan({ harness: "cursor", models: ["m1", "m2"], reasoning: "low,high", body: "x", count: 2 }).ok === true);
check("plan: cursor reasoning list without models fails", validateLaunchPlan({ harness: "cursor", reasoning: ["low", "high"], body: "x", count: 2 }).ok === false);
check("plan: deepseek accepted", validateLaunchPlan({ harness: "deepseek", body: "x" }).ok === true);
check("plan: deepseek autoEdits warns", (() => { const v = validateLaunchPlan({ harness: "deepseek", body: "x", permission: "autoEdits" }); return v.ok === true && v.warnings.join().includes("deepseek has no autoEdits"); })());

// ---- lib: model catalog ----
const cat = getDiscoveredModels();
check("catalog: claude has opus 5.5", cat.claude.some((m) => m.id === "claude-opus-5-5"));
check("catalog: claude has 3.7", cat.claude.some((m) => m.id === "claude-3-7-sonnet"));
check("catalog: codex has gpt-6.1-sol", cat.codex.some((m) => m.id === "gpt-6.1-sol"));
check("catalog: codex has o3-mini", cat.codex.some((m) => m.id === "o3-mini"));
check("catalog: antigravity has 3.8-flash", cat.antigravity.some((m) => m.id === "gemini-3.8-flash"));
check("catalog: antigravity has 2.5-pro", cat.antigravity.some((m) => m.id === "gemini-2.5-pro"));
check("catalog: grok has 4.7", cat.grok.some((m) => m.id === "grok-4.7"));
check("catalog: grok has grok-3", cat.grok.some((m) => m.id === "grok-3"));
check("catalog: cursor has grok-4.7", cat.cursor.some((m) => m.id === "cursor/grok-4.7"));
check("catalog: opencode has models", Array.isArray(cat.opencode) && cat.opencode.length > 0);
check("catalog: qwen has 3.8-max", cat.qwen.some((m) => m.id === "qwen3.8-max"));
check("catalog: deepseek has flash + v4-pro", cat.deepseek.some((m) => m.id === "deepseek-flash") && cat.deepseek.some((m) => m.id === "deepseek-v4-pro"));

// ---- lib: pair URL fragment rule ----
const url = buildPairUrl({ envId: "env-1", routes: ["http://pc:8471"], caps: ["hlc", "launch"], pairToken: "abp-secret123" });
check("pair: url shape", url.startsWith("crewbus://pair?env=") && url.includes("#abp-secret123"));
check("pair: secret in fragment never query", !url.split("#")[0].includes("abp-secret123"));
check("advertise: shape", (() => { const a = advertiseEnv({ envId: "e", routes: ["r"], capabilities: ["c"] }); return a.envId === "e" && a.advertisedRoutes[0] === "r"; })());

// ---- lib: wizard parsers (pure, no TTY needed) ----
const menuRows = detectHarnessBinaries();
check("wizard: menu lists 9 drivers", formatHarnessMenu(menuRows).split("\n").length === 9);
check("wizard: harness by number", parseHarnessChoice(menuRows, "2") === menuRows[1].driver);
check("wizard: harness by name (case-insensitive)", parseHarnessChoice(menuRows, "CLAUDE") === "claude");
check("wizard: harness by display name", parseHarnessChoice(menuRows, menuRows[0].displayName) === menuRows[0].driver);
check("wizard: multi-harness by numbers", parseHarnessChoice(menuRows, "1,2") === `${menuRows[0].driver},${menuRows[1].driver}`);
check("wizard: multi-harness by names", parseHarnessChoice(menuRows, "claude, grok") === "claude,grok");
check("wizard: harness garbage null", parseHarnessChoice(menuRows, "nope") === null && parseHarnessChoice(menuRows, "0") === null && parseHarnessChoice(menuRows, "") === null);
check("wizard: count blank->def", parseCountChoice("", 1) === 1);
check("wizard: count int", parseCountChoice("3", 1) === 3);
check("wizard: count garbage null", parseCountChoice("x", 1) === null && parseCountChoice("0", 1) === null);
check("wizard: permission number+name+default", parsePermissionChoice("3", "supervised") === "auto" && parsePermissionChoice("full", "supervised") === "full" && parsePermissionChoice("", "supervised") === "supervised");
check("wizard: permission garbage null", parsePermissionChoice("nope", "supervised") === null);
check("wizard: yes/no parse", parseYesNo("y", false) === true && parseYesNo("N", true) === false && parseYesNo("", true) === true && parseYesNo("maybe", false) === null);
check("wizard: @path is file ref", isBodyFileRef("@brief.md") === true && isBodyFileRef("plain brief") === false);
// ---- CLI: harnesses ----
const board = fs.mkdtempSync(path.join(os.tmpdir(), "cb-launch-"));
const env = { ...process.env, CREWBUS_DIR: board };
const run = (args) => execFileSync("node", [CLI, ...args], { env, cwd: os.tmpdir(), stdio: ["ignore", "pipe", "pipe"] }).toString();
check("cli: harnesses lists 9", run(["harnesses"]).split("\n").filter((l) => l.includes("file") || l.includes("stdin") || l.includes("inline")).length === 9);
check("cli: harnesses --json parses", JSON.parse(run(["harnesses", "--json"])).length === 9);

// ---- CLI: spawn dry-run (boots nothing) ----
const dry = run(["spawn", "--harness", "grok", "--body", "audit scope", "--dry-run"]);
check("cli: spawn dry-run shows command", dry.includes("grok --prompt-file"));
const briefPath = path.join(board, "brief.md");
fs.writeFileSync(briefPath, "brief from file");
const bodyFileDry = run(["spawn", "--harness", "grok", "--body-file", briefPath, "--dry-run"]);
check("cli: spawn --body-file dry-run succeeds", bodyFileDry.includes("grok --prompt-file"));

// ---- CLI: validation failures ----
let badFails = false;
try {
  run(["spawn", "--harness", "nope", "--body", "x", "--dry-run"]);
} catch (e) {
  badFails = String((e.stdout || "") + (e.stderr || "")).includes("unknown --harness");
}
check("cli: spawn unknown harness fails loud", badFails);

let missingBodyFails = false;
try {
  run(["spawn", "--harness", "claude"]);
} catch (e) {
  missingBodyFails = String((e.stdout || "") + (e.stderr || "")).includes("missing message body");
}
check("cli: spawn missing body fails loud", missingBodyFails);

let badPermFails = false;
try {
  run(["spawn", "--harness", "claude", "--body", "x", "--permission", "bogus", "--dry-run"]);
} catch (e) {
  badPermFails = String((e.stdout || "") + (e.stderr || "")).includes("invalid --permission");
}
check("cli: spawn invalid --permission fails loud", badPermFails);

// ---- CLI: --yes is the headless danger confirm for --permission full ----
const yesDry = run(["spawn", "--harness", "grok", "--body", "x", "--permission", "full", "--yes", "--dry-run"]);
check("cli: spawn full + --yes dry-runs (no --i-understand-danger)", yesDry.includes("grok --prompt-file"));

// ---- CLI: live spawn + kill ----
const leadReg = run(["worker-auto", "init"]);
const leadTok = ((leadReg.match(/token (abt-[0-9a-f]+)/) || [])[1]) || "";
const live = run(["spawn", "--token", leadTok, "--harness", "opencode", "--to", "lw1", "--body", "quick check"]);
check("cli: live spawn boots worker", live.includes("spawned lw1 pid"));
execFileSync("node", [CLI, "spawn-kill", "--from", "worker-auto", "--token", leadTok, "--to", "lw1"], { env, cwd: os.tmpdir(), stdio: ["ignore", "pipe", "pipe"] });

// ---- CLI: relay pair qr (lead is first-registered = admin) ----
const qr = JSON.parse(run(["relay", "pair", "qr", "--from", "worker-auto", "--token", leadTok, "--routes", "http://pc:8471", "--json"]));
check("cli: pair qr url fragment secret", !!qr.pairUrl && qr.pairUrl.includes("#abp-") && !qr.pairUrl.split("#")[0].includes("abp-"));

fs.rmSync(board, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall launch tests passed");
