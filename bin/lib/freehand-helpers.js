#!/usr/bin/env node
// bin/lib/freehand-helpers.js — Zero-dependency helper library & $PATH shims
// for Crewbus Freehand `assist` and `guided` modes (docs/FREEHAND_SMALL_MODELS_SPEC.md).
// Single implementation, two frontends:
//   - $FREEHAND_SESSION/bin/{cb-read,cb-patch,cb-find,cb-ctx} (assist mode)
//   - in-process calls for guided structured tools (read_file, edit_file, search)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "__pycache__"]);

export function cbRead({ file, start = 1, end, cwd = process.cwd(), maxChars = 24_000 }) {
  if (!file) return { ok: false, output: "cb-read: missing <file>" };
  const target = path.resolve(cwd, String(file));
  if (!fs.existsSync(target)) return { ok: false, output: `cb-read: file not found: ${file}` };
  const stat = fs.statSync(target);
  if (!stat.isFile()) return { ok: false, output: `cb-read: not a regular file: ${file}` };
  const lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
  const s = Math.max(1, Number(start) || 1);
  const e = end !== undefined && end !== "" ? Math.min(lines.length, Math.max(s, Number(end) || lines.length)) : Math.min(lines.length, s + 299);
  const out = [];
  let chars = 0;
  let truncated = false;
  for (let i = s; i <= e; i++) {
    const line = `${i}: ${lines[i - 1]}`;
    if (chars + line.length + 1 > maxChars && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(line);
    chars += line.length + 1;
  }
  let text = out.join("\n");
  if (truncated || e < lines.length) {
    text += `\n[cb-read] showing lines ${s}-${s + out.length - 1} of ${lines.length}. Pass start/end to view more.`;
  }
  return { ok: true, totalLines: lines.length, start: s, end: s + out.length - 1, output: text };
}

function findNearestRange(haystackLines, needleLines) {
  if (!needleLines.length || !haystackLines.length) return null;
  const firstTrim = needleLines[0].trim();
  const scores = [];
  for (let i = 0; i < haystackLines.length; i++) {
    const hTrim = haystackLines[i].trim();
    if (!firstTrim || !hTrim) continue;
    let matches = 0;
    const span = Math.min(needleLines.length, haystackLines.length - i);
    for (let j = 0; j < span; j++) {
      if (haystackLines[i + j].trim() === needleLines[j].trim()) matches++;
    }
    if (matches > 0) {
      scores.push({ start: i + 1, end: i + span, matches, exactIndent: haystackLines[i] === needleLines[0] });
    }
  }
  if (scores.length === 0) return null;
  scores.sort((a, b) => b.matches - a.matches || (b.exactIndent ? 1 : 0) - (a.exactIndent ? 1 : 0));
  return scores[0];
}

export function cbPatch({ file, oldText, newText = "", all = false, cwd = process.cwd() }) {
  if (!file) return { ok: false, output: "cb-patch: missing <file>" };
  if (oldText === undefined || oldText === "") return { ok: false, output: "cb-patch: missing old text" };
  const target = path.resolve(cwd, String(file));
  if (!fs.existsSync(target)) return { ok: false, output: `cb-patch: file not found: ${file}` };
  const content = fs.readFileSync(target, "utf8");
  const idx = content.indexOf(oldText);
  if (idx === -1) {
    const hLines = content.split(/\r?\n/);
    const nLines = oldText.split(/\r?\n/);
    const near = findNearestRange(hLines, nLines);
    const hint = near
      ? ` Nearest match around lines ${near.start}-${near.end} (${near.matches}/${nLines.length} lines matched ignoring leading/trailing whitespace${near.exactIndent ? "" : "; check indentation"}).`
      : "";
    return { ok: false, file, output: `cb-patch: target text not found in ${file}.${hint}` };
  }
  const secondIdx = content.indexOf(oldText, idx + oldText.length);
  if (secondIdx !== -1 && !all) {
    let count = 1;
    let pos = idx;
    while ((pos = content.indexOf(oldText, pos + oldText.length)) !== -1) count++;
    return { ok: false, file, output: `cb-patch: ambiguous target (${count} matches in ${file}). Provide more context or pass --all.` };
  }
  const updated = all ? content.split(oldText).join(newText) : content.slice(0, idx) + newText + content.slice(idx + oldText.length);
  fs.writeFileSync(target, updated, "utf8");
  const replacedCount = all ? content.split(oldText).length - 1 : 1;
  return { ok: true, file, replaced: replacedCount, output: `cb-patch: replaced ${replacedCount} occurrence(s) in ${file}` };
}

function globToRegex(glob) {
  const esc = String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

export function cbFind({ pattern, dir = ".", glob, cwd = process.cwd(), maxHits = 100 }) {
  if (!pattern) return { ok: false, output: "cb-find: missing <pattern>" };
  const root = path.resolve(cwd, String(dir));
  if (!fs.existsSync(root)) return { ok: false, output: `cb-find: directory not found: ${dir}` };
  let re;
  try {
    re = new RegExp(String(pattern), "i");
  } catch {
    re = new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const globRe = glob ? globToRegex(glob) : null;
  const hits = [];

  function walk(cur) {
    if (hits.length >= maxHits) return;
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (hits.length >= maxHits) return;
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        if (globRe && !globRe.test(ent.name)) continue;
        let text;
        try { text = fs.readFileSync(full, "utf8"); } catch { continue; }
        if (text.includes("\0")) continue;
        const lines = text.split(/\r?\n/);
        const rel = path.relative(cwd, full).replace(/\\/g, "/");
        for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
          if (re.test(lines[i])) {
            hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 200)}`);
          }
        }
      }
    }
  }

  walk(root);
  if (hits.length === 0) return { ok: true, hits: 0, output: `cb-find: no matches for "${pattern}"` };
  const suffix = hits.length >= maxHits ? `\n[cb-find] capped at ${maxHits} hits.` : "";
  return { ok: true, hits: hits.length, output: hits.join("\n") + suffix };
}

function collectToolIds(msg) {
  const uses = [];
  const results = [];
  if (!msg || typeof msg !== "object") return { uses, results };
  // OpenAI format
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) if (tc && tc.id) uses.push(tc.id);
  }
  if (msg.role === "tool" && msg.tool_call_id) results.push(msg.tool_call_id);
  // Anthropic format
  if (Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (b && b.type === "tool_use" && b.id) uses.push(b.id);
      if (b && b.type === "tool_result" && b.tool_use_id) results.push(b.tool_use_id);
    }
  }
  return { uses, results };
}

export function sanitizeToolPairing(messages) {
  const validUseIds = new Set();
  for (const m of messages) {
    for (const id of collectToolIds(m).uses) validUseIds.add(id);
  }
  const resultIds = new Set();
  for (const m of messages) {
    for (const id of collectToolIds(m).results) resultIds.add(id);
  }
  // Keep only messages whose tool_use/tool_result pairs are intact.
  return messages.filter((m) => {
    const { uses, results } = collectToolIds(m);
    if (uses.length > 0 && uses.some((id) => !resultIds.has(id))) return false;
    if (results.length > 0 && results.some((id) => !validUseIds.has(id))) return false;
    return true;
  });
}

function estimateMsgChars(msg) {
  try { return JSON.stringify(msg).length; } catch { return 0; }
}

export function cbCtx({ transcriptPath, action = "stats", arg }) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ok: false, output: `cb-ctx: transcript not found at ${transcriptPath}` };
  }
  let messages;
  try {
    messages = JSON.parse(fs.readFileSync(transcriptPath, "utf8"));
  } catch (err) {
    return { ok: false, output: `cb-ctx: invalid JSON in transcript.json (${err.message})` };
  }
  if (!Array.isArray(messages)) {
    return { ok: false, output: "cb-ctx: transcript.json must be a JSON array" };
  }

  if (action === "stats") {
    const chars = messages.reduce((sum, m) => sum + estimateMsgChars(m), 0);
    return {
      ok: true,
      count: messages.length,
      chars,
      estTokens: Math.floor(chars / 4),
      output: `cb-ctx stats: ${messages.length} messages | ${chars} chars | ~${Math.floor(chars / 4)} tokens`,
    };
  }

  if (action === "prune") {
    const m = String(arg || "").match(/^(\d+)(?:-(\d+))?$/);
    if (!m) return { ok: false, output: "cb-ctx prune: pass <start-end> (1-based message indices)" };
    const s = Math.max(1, Number(m[1]));
    const e = m[2] ? Math.min(messages.length, Number(m[2])) : s;
    const before = messages.length;
    const remaining = messages.filter((_, i) => (i + 1) < s || (i + 1) > e);
    const cleaned = sanitizeToolPairing(remaining);
    fs.writeFileSync(transcriptPath, JSON.stringify(cleaned, null, 2), "utf8");
    return {
      ok: true,
      before,
      after: cleaned.length,
      output: `cb-ctx prune: ${before} -> ${cleaned.length} messages (tool_use/tool_result pairing preserved)`,
    };
  }

  if (action === "shrink-outputs") {
    const maxChars = Math.max(200, Number(arg) || 1500);
    let shrunk = 0;
    const updated = messages.map((msg) => {
      if (msg && msg.role === "tool" && typeof msg.content === "string" && msg.content.length > maxChars) {
        shrunk++;
        return { ...msg, content: `${msg.content.slice(0, maxChars)}\n... [cb-ctx shrunk from ${msg.content.length} chars]` };
      }
      if (msg && Array.isArray(msg.content)) {
        const nextContent = msg.content.map((b) => {
          if (b && b.type === "tool_result" && typeof b.content === "string" && b.content.length > maxChars) {
            shrunk++;
            return { ...b, content: `${b.content.slice(0, maxChars)}\n... [cb-ctx shrunk from ${b.content.length} chars]` };
          }
          return b;
        });
        return { ...msg, content: nextContent };
      }
      return msg;
    });
    fs.writeFileSync(transcriptPath, JSON.stringify(updated, null, 2), "utf8");
    return {
      ok: true,
      shrunk,
      output: `cb-ctx shrink-outputs: shrunk ${shrunk} tool output(s) to max ${maxChars} chars`,
    };
  }

  return { ok: false, output: `cb-ctx: unknown action "${action}" (want stats|prune|shrink-outputs)` };
}

export function installHelperShims(sessionDir) {
  const binDir = path.join(sessionDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = fileURLToPath(import.meta.url);
  const shims = [
    ["cb-read", "read"],
    ["cb-patch", "patch"],
    ["cb-find", "find"],
    ["cb-ctx", "ctx"],
  ];
  for (const [name, subcmd] of shims) {
    const p = path.join(binDir, name);
    const body = `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" ${subcmd} "$@"\n`;
    fs.writeFileSync(p, body, { encoding: "utf8", mode: 0o755 });
    if (process.platform === "win32") {
      const cmdPath = path.join(binDir, `${name}.cmd`);
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" ${subcmd} %*\r\n`, "utf8");
    }
  }
  return binDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , cmd, ...args] = process.argv;
  let res;
  if (cmd === "read") {
    res = cbRead({ file: args[0], start: args[1], end: args[2] });
  } else if (cmd === "patch") {
    const file = args[0];
    let oldText = "";
    let newText = "";
    let all = false;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--old-file" && args[i + 1]) oldText = fs.readFileSync(args[++i], "utf8");
      else if (args[i] === "--new-file" && args[i + 1]) newText = fs.readFileSync(args[++i], "utf8");
      else if (args[i] === "--all") all = true;
    }
    res = cbPatch({ file, oldText, newText, all });
  } else if (cmd === "find") {
    let pattern = args[0];
    let dir = ".";
    let glob;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--glob" && args[i + 1]) glob = args[++i];
      else if (!args[i].startsWith("--")) dir = args[i];
    }
    res = cbFind({ pattern, dir, glob });
  } else if (cmd === "ctx") {
    const transcriptPath = process.env.FREEHAND_SESSION ? path.join(process.env.FREEHAND_SESSION, "transcript.json") : path.join(process.cwd(), "transcript.json");
    res = cbCtx({ transcriptPath, action: args[0] || "stats", arg: args[1] });
  } else {
    res = { ok: false, output: `unknown helper command "${cmd}" (want read|patch|find|ctx)` };
  }
  process.stdout.write(`${res.output}\n`);
  process.exit(res.ok ? 0 : 1);
}
