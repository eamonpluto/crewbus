// bin/lib/env-file.js — safe .env-file loader for `supervisor run`
// (and OS service installs). KEY=VALUE, comments, blank lines, optional
// matching single/double quotes, no shell expansion, values override the
// inherited environment. Errors never include values or value fragments.
// Zero-dependency Node >= 18.

import fs from "node:fs";
import path from "node:path";

export const ENV_FILE_MAX_BYTES = 1024 * 1024;
export const ENV_LINE_MAX_BYTES = 16 * 1024;
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function unescapeDouble(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") { out += ch; continue; }
    const nxt = raw[i + 1];
    if (nxt === undefined) { out += "\\"; break; }
    if (nxt === "n") out += "\n";
    else if (nxt === "r") out += "\r";
    else if (nxt === "t") out += "\t";
    else if (nxt === "\\" || nxt === '"' || nxt === "'") out += nxt;
    else out += "\\" + nxt;
    i += 1;
  }
  return out;
}

function parseValue(raw, lineNo) {
  const s = raw.trim();
  if (s === "") return "";
  const first = s[0];
  if (first === '"' || first === "'") {
    // Find matching closing quote honoring backslash escapes in double quotes.
    let end = -1;
    if (first === "'") {
      end = s.indexOf("'", 1);
    } else {
      for (let i = 1; i < s.length; i++) {
        if (s[i] === "\\") { i++; continue; }
        if (s[i] === '"') { end = i; break; }
      }
    }
    if (end < 0) {
      const e = new Error(`env-file line ${lineNo}: unterminated quoted value`);
      e.code = "EENVLINE";
      e.line = lineNo;
      throw e;
    }
    const rest = s.slice(end + 1).trim();
    if (rest !== "" && !rest.startsWith("#")) {
      const e = new Error(`env-file line ${lineNo}: unexpected characters after quoted value`);
      e.code = "EENVLINE";
      e.line = lineNo;
      throw e;
    }
    const inside = s.slice(1, end);
    return first === "'" ? inside : unescapeDouble(inside);
  }
  // Unquoted value: trim surrounding whitespace; keep # verbatim because a
  // password/token may contain it. Strip trailing comment only when preceded
  // by whitespace and the value contains no obvious secret marker? Keep it
  // simple and literal; comments are whole-line only.
  return s;
}

// Pure parser. Returns { ok: true, vars: {KEY: VALUE}, keys } or
// { ok: false, errors: [{ line, message }], vars: {} }. Never includes values
// in error messages.
export function parseEnvFile(text) {
  const errors = [];
  const vars = {};
  const keys = [];
  if (typeof text !== "string") {
    return { ok: false, errors: [{ line: 0, message: "env-file content is not text" }], vars, keys };
  }
  if (Buffer.byteLength(text, "utf8") > ENV_FILE_MAX_BYTES) {
    return { ok: false, errors: [{ line: 0, message: `env-file exceeds ${ENV_FILE_MAX_BYTES} bytes` }], vars, keys };
  }
  // Strip UTF-8 BOM.
  const body = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    let line = lines[i];
    if (Buffer.byteLength(line, "utf8") > ENV_LINE_MAX_BYTES) {
      errors.push({ line: lineNo, message: "line too long" });
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (line.includes("\0")) {
      errors.push({ line: lineNo, message: "NUL byte in line" });
      continue;
    }
    let assign = trimmed;
    if (/^export\s+/.test(assign)) assign = assign.replace(/^export\s+/, "");
    const eq = assign.indexOf("=");
    if (eq <= 0) {
      errors.push({ line: lineNo, message: "expected KEY=VALUE" });
      continue;
    }
    const key = assign.slice(0, eq).trim();
    if (!KEY_RE.test(key)) {
      errors.push({ line: lineNo, message: "invalid variable name" });
      continue;
    }
    let val;
    try {
      val = parseValue(assign.slice(eq + 1), lineNo);
    } catch (e) {
      errors.push({ line: lineNo, message: String(e.message || e) });
      continue;
    }
    if (val.includes("\0")) {
      errors.push({ line: lineNo, message: "NUL byte in value" });
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(vars, key)) keys.push(key);
    vars[key] = val;
  }
  return { ok: errors.length === 0, errors, vars, keys };
}

// Read and parse an env-file. Throws Error with sanitized messages only.
export function readEnvFile(filePath) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new Error("env-file path is empty");
  }
  const abs = path.resolve(filePath);
  let st;
  try {
    st = fs.statSync(abs);
  } catch (e) {
    const err = new Error(`cannot read env-file ${abs}: ${e && e.code ? e.code : "not accessible"}`);
    err.code = e && e.code ? e.code : "ENOENT";
    throw err;
  }
  if (!st.isFile()) {
    const err = new Error(`env-file ${abs} is not a regular file`);
    err.code = "EINVAL";
    throw err;
  }
  if (st.size > ENV_FILE_MAX_BYTES) {
    const err = new Error(`env-file ${abs} exceeds ${ENV_FILE_MAX_BYTES} bytes`);
    err.code = "E2BIG";
    throw err;
  }
  const text = fs.readFileSync(abs, "utf8");
  const parsed = parseEnvFile(text);
  if (!parsed.ok) {
    const first = parsed.errors[0];
    const err = new Error(`invalid env-file ${abs}: line ${first.line}: ${first.message}`);
    err.code = "EENVFILE";
    err.line = first.line;
    err.errors = parsed.errors;
    throw err;
  }
  return { path: abs, vars: parsed.vars, keys: parsed.keys, mode: st.mode };
}

// Apply an env-file into target env (default process.env). Values override
// inherited vars. Optional allowMissing permits a nonexistent file (used by
// service install). Returns sanitized metadata only (never values).
export function loadEnvFile(filePath, opts = {}) {
  const env = opts.env || process.env;
  let loaded;
  try {
    loaded = readEnvFile(filePath);
  } catch (e) {
    if (opts.allowMissing && e && (e.code === "ENOENT" || e.code === "ENOTDIR")) {
      return { loaded: false, missing: true, path: path.resolve(String(filePath || "")), keys: [], count: 0, warnings: [] };
    }
    throw e;
  }
  const warnings = [];
  if (opts.checkMode !== false && process.platform !== "win32") {
    try {
      if ((loaded.mode & 0o077) !== 0) warnings.push("env-file permissions are broader than 0600; consider chmod 600");
    } catch {}
  }
  for (const k of loaded.keys) env[k] = loaded.vars[k];
  return { loaded: true, missing: false, path: loaded.path, keys: loaded.keys.slice(), count: loaded.keys.length, warnings };
}

export function checkEnvFilePermissions(filePath) {
  try {
    const st = fs.statSync(path.resolve(filePath));
    if (!st.isFile()) return { ok: false, warning: "not a regular file" };
    if (process.platform === "win32") return { ok: true, warning: null };
    const broad = (st.mode & 0o077) !== 0;
    return { ok: !broad, warning: broad ? "mode is broader than 0600" : null, mode: st.mode & 0o777 };
  } catch (e) {
    return { ok: false, warning: e && e.code === "ENOENT" ? "missing" : "unreadable", missing: e && e.code === "ENOENT" };
  }
}
