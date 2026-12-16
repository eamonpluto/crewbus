import { buildSpawnPrompt, buildRespawnBrief } from "../bin/lib/spawn.js";

let failures = 0;
const check = (label, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failures++;
};

// --- buildSpawnPrompt carries the blocked-approval step ---
const prompt = buildSpawnPrompt({
  name: "w",
  orchestrator: "orchestrator",
  body: "b",
  replyId: "msg-1",
  cwd: "/tmp",
  root: "/tmp/.crewbus",
});

check("spawn prompt: approval subject line", prompt.includes('subject "approval:'));
check("spawn prompt: high priority ask", prompt.includes("send --priority high"));
check("spawn prompt: threaded on brief id", prompt.includes("--reply msg-1"));
check("spawn prompt: body keys", ["command:", "cwd:", "why:", "tried-instead:"].every((k) => prompt.includes(k)));
check("spawn prompt: listen 300s fail-closed", prompt.includes("listen --timeout 300000") && prompt.includes("300s") && prompt.includes("fail-closed"));
check("spawn prompt: verdict outcomes", prompt.includes("approved") && prompt.includes("denied"));
check("spawn prompt: orchestrator-only verdicts", prompt.includes("only from orchestrator"));
check("spawn prompt: secrets never approvable", prompt.includes("never approvable"));

// --- buildRespawnBrief points at the same protocol ---
const brief = buildRespawnBrief({
  name: "w",
  attempt: 2,
  origPromptPath: "/l/w.prompt.md",
  briefId: "msg-1",
  harnessSessionId: "SID",
  harness: "claude",
  orchestrator: "orchestrator",
});

check("respawn brief: points at approval protocol", brief.includes("approval:") && brief.includes("300000"));

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\napproval-protocol: all green");
