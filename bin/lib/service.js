// Native OS service backend and pure artifact renderers (R2.1).
// Supports Linux (systemd), macOS (launchd), and Windows (Task Scheduler + .cmd wrapper).
// Service definitions never contain secret env values — only optional --env-file paths.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { SERVICE_ID_LENGTH, SERVICE_DEFAULTS } from "./supervisor-constants.js";
import { supervisorServicePath } from "./crew-store.js";

function xmlEscape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function systemdQuote(s) {
  return `"${String(s ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/%/g, "%%")}"`;
}

function cmdQuote(s) {
  return `"${String(s ?? "").replace(/"/g, '""').replace(/%/g, "%%")}"`;
}

export function canonicalBoardPath(boardDir, platform = process.platform) {
  const abs = path.resolve(String(boardDir || ".crewbus"));
  if (platform === "win32") {
    return abs.replace(/\//g, "\\").toLowerCase();
  }
  return abs;
}

export function serviceIdForBoard(boardDir, platform = process.platform) {
  const canon = canonicalBoardPath(boardDir, platform);
  return crypto.createHash("sha256").update(canon, "utf8").digest("hex").slice(0, SERVICE_ID_LENGTH);
}

export function serviceMetaPath(boardDir) {
  return supervisorServicePath(boardDir);
}

export function serviceNames(boardDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const scope = opts.scope === "system" ? "system" : "user";
  const id = serviceIdForBoard(boardDir, platform);
  const home = opts.home || os.homedir();
  const unitName = `crewbus-supervisor-${id}.service`;
  const launchdLabel = `io.crewbus.supervisor.${id}`;
  const winTaskName = `Crewbus\\Supervisor-${id}`;
  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const winDir = scope === "system"
    ? path.join(process.env.ProgramData || "C:\\ProgramData", "crewbus", "supervisor")
    : path.join(localAppData, "crewbus", "supervisor");

  return {
    id,
    scope,
    platform,
    unitName,
    unitPath: scope === "system"
      ? path.join("/etc/systemd/system", unitName)
      : path.join(home, ".config", "systemd", "user", unitName),
    launchdLabel,
    plistPath: scope === "system"
      ? path.join("/Library/LaunchDaemons", `${launchdLabel}.plist`)
      : path.join(home, "Library", "LaunchAgents", `${launchdLabel}.plist`),
    winTaskName,
    winWrapperPath: path.join(winDir, `supervisor-${id}.cmd`),
    winXmlPath: path.join(winDir, `supervisor-${id}.xml`),
  };
}

export function renderSystemdUnit(opts = {}) {
  const scope = opts.scope === "system" ? "system" : "user";
  const nodeBin = opts.nodeBin || process.execPath;
  const cliPath = opts.cliPath || path.resolve("bin/crewbus.js");
  const boardDir = path.resolve(opts.boardDir || ".crewbus");
  const execParts = [
    systemdQuote(nodeBin),
    systemdQuote(cliPath),
    "supervisor",
    "run",
    "--board",
    systemdQuote(boardDir),
  ];
  if (opts.envFile) {
    execParts.push("--env-file", systemdQuote(path.resolve(opts.envFile)));
  }
  const pathVal = opts.pathEnv || process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const wantedBy = scope === "system" ? "multi-user.target" : "default.target";
  const restartSec = opts.restartSec ?? SERVICE_DEFAULTS.restartSec ?? 2;

  return [
    "[Unit]",
    `Description=Crewbus Supervisor (${serviceIdForBoard(boardDir, "linux")})`,
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${execParts.join(" ")}`,
    `Environment=${systemdQuote(`PATH=${pathVal}`)}`,
    "Restart=always",
    `RestartSec=${restartSec}`,
    "KillMode=process",
    "",
    "[Install]",
    `WantedBy=${wantedBy}`,
    "",
  ].join("\n");
}

export function renderLaunchdPlist(opts = {}) {
  const nodeBin = opts.nodeBin || process.execPath;
  const cliPath = opts.cliPath || path.resolve("bin/crewbus.js");
  const boardDir = path.resolve(opts.boardDir || ".crewbus");
  const id = serviceIdForBoard(boardDir, "darwin");
  const label = opts.label || `io.crewbus.supervisor.${id}`;
  const pathVal = opts.pathEnv || process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const logDir = opts.logDir || path.join(boardDir, "logs");

  const args = [nodeBin, cliPath, "supervisor", "run", "--board", boardDir];
  if (opts.envFile) {
    args.push("--env-file", path.resolve(opts.envFile));
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...args.map((a) => `    <string>${xmlEscape(a)}</string>`),
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>ThrottleInterval</key>",
    "  <integer>2</integer>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>PATH</key>",
    `    <string>${xmlEscape(pathVal)}</string>`,
    "  </dict>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(path.join(logDir, "supervisor.out.log"))}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(path.join(logDir, "supervisor.err.log"))}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function renderWindowsWrapperCmd(opts = {}) {
  const nodeBin = opts.nodeBin || process.execPath;
  const cliPath = opts.cliPath || path.resolve("bin/crewbus.js");
  const boardDir = opts.boardDir || ".crewbus";
  const pathVal = opts.pathEnv || process.env.PATH || "";
  const parts = [
    cmdQuote(nodeBin),
    cmdQuote(cliPath),
    "supervisor",
    "run",
    "--board",
    cmdQuote(boardDir),
  ];
  if (opts.envFile) {
    parts.push("--env-file", cmdQuote(opts.envFile));
  }
  const lines = [
    "@echo off",
    "setlocal",
  ];
  if (pathVal) {
    lines.push(`set "PATH=${String(pathVal).replace(/"/g, "")}"`);
  }
  lines.push(parts.join(" "));
  return lines.join("\r\n") + "\r\n";
}

export function renderWindowsTaskXml(opts = {}) {
  const scope = opts.scope === "system" ? "system" : "user";
  const wrapperPath = opts.wrapperPath || serviceNames(opts.boardDir || ".crewbus", { platform: "win32", scope }).winWrapperPath;
  const trigger = scope === "system"
    ? "    <BootTrigger><Enabled>true</Enabled></BootTrigger>"
    : "    <LogonTrigger><Enabled>true</Enabled></LogonTrigger>";

  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <Triggers>",
    trigger,
    "  </Triggers>",
    "  <Settings>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <RestartOnFailure>",
    "      <Interval>PT1M</Interval>",
    "      <Count>999</Count>",
    "    </RestartOnFailure>",
    "    <Enabled>true</Enabled>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${xmlEscape(wrapperPath)}</Command>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n");
}

function defaultRunner(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function writeServiceMeta(boardDir, meta) {
  const p = serviceMetaPath(boardDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(meta, null, 2) + "\n", "utf8");
  return p;
}

export function readServiceMeta(boardDir) {
  try {
    return JSON.parse(fs.readFileSync(serviceMetaPath(boardDir), "utf8"));
  } catch {
    return null;
  }
}

export function renderServiceArtifacts(boardDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const scope = opts.scope === "system" ? "system" : "user";
  const names = serviceNames(boardDir, { platform, scope, home: opts.home, localAppData: opts.localAppData });
  if (platform === "darwin") {
    return { names, artifacts: { plist: renderLaunchdPlist({ ...opts, boardDir, scope, label: names.launchdLabel }) } };
  }
  if (platform === "win32") {
    return {
      names,
      artifacts: {
        wrapper: renderWindowsWrapperCmd({ ...opts, boardDir, scope }),
        xml: renderWindowsTaskXml({ ...opts, boardDir, scope, wrapperPath: names.winWrapperPath }),
      },
    };
  }
  return { names, artifacts: { unit: renderSystemdUnit({ ...opts, boardDir, scope }) } };
}

export function installService(boardDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const scope = opts.scope === "system" ? "system" : "user";
  const dryRun = Boolean(opts.dryRun);
  const printOnly = Boolean(opts.printOnly);
  const run = typeof opts.run === "function" ? opts.run : defaultRunner;
  const { names, artifacts } = renderServiceArtifacts(boardDir, { ...opts, platform, scope });

  if (printOnly) {
    return { ok: true, printOnly: true, names, artifacts };
  }

  const actions = [];
  const meta = {
    installed: true,
    serviceId: names.id,
    platform,
    scope,
    board: path.resolve(boardDir),
    envFile: opts.envFile ? path.resolve(opts.envFile) : null,
    installedAt: new Date().toISOString(),
  };

  if (platform === "linux") {
    actions.push({ action: "write_file", path: names.unitPath });
    const ctlArgs = scope === "system" ? [] : ["--user"];
    actions.push({ action: "exec", cmd: "systemctl", args: [...ctlArgs, "daemon-reload"] });
    actions.push({ action: "exec", cmd: "systemctl", args: [...ctlArgs, "enable", ...(opts.noStart ? [] : ["--now"]), names.unitName] });
    if (!dryRun) {
      fs.mkdirSync(path.dirname(names.unitPath), { recursive: true });
      fs.writeFileSync(names.unitPath, artifacts.unit, "utf8");
      run("systemctl", [...ctlArgs, "daemon-reload"]);
      run("systemctl", [...ctlArgs, "enable", ...(opts.noStart ? [] : ["--now"]), names.unitName]);
      writeServiceMeta(boardDir, { ...meta, unitPath: names.unitPath, unitName: names.unitName });
    }
  } else if (platform === "darwin") {
    const domain = scope === "system" ? "system" : `gui/${process.getuid ? process.getuid() : 0}`;
    actions.push({ action: "write_file", path: names.plistPath });
    actions.push({ action: "exec", cmd: "launchctl", args: ["bootstrap", domain, names.plistPath] });
    if (!dryRun) {
      fs.mkdirSync(path.dirname(names.plistPath), { recursive: true });
      fs.writeFileSync(names.plistPath, artifacts.plist, "utf8");
      try { run("launchctl", ["bootout", domain, names.plistPath]); } catch {}
      run("launchctl", ["bootstrap", domain, names.plistPath]);
      writeServiceMeta(boardDir, { ...meta, plistPath: names.plistPath, label: names.launchdLabel });
    }
  } else if (platform === "win32") {
    actions.push({ action: "write_file", path: names.winWrapperPath });
    actions.push({ action: "write_file", path: names.winXmlPath });
    actions.push({ action: "exec", cmd: "schtasks", args: ["/Create", "/F", "/TN", names.winTaskName, "/XML", names.winXmlPath] });
    if (!opts.noStart) {
      actions.push({ action: "exec", cmd: "schtasks", args: ["/Run", "/TN", names.winTaskName] });
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(names.winWrapperPath), { recursive: true });
      fs.writeFileSync(names.winWrapperPath, artifacts.wrapper, "utf8");
      fs.writeFileSync(names.winXmlPath, artifacts.xml, "utf16le");
      run("schtasks", ["/Create", "/F", "/TN", names.winTaskName, "/XML", names.winXmlPath]);
      if (!opts.noStart) run("schtasks", ["/Run", "/TN", names.winTaskName]);
      writeServiceMeta(boardDir, { ...meta, taskName: names.winTaskName, wrapperPath: names.winWrapperPath });
    }
  }

  return { ok: true, dryRun, names, actions, meta, artifacts };
}

export function uninstallService(boardDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const scope = opts.scope === "system" ? "system" : "user";
  const dryRun = Boolean(opts.dryRun);
  const run = typeof opts.run === "function" ? opts.run : defaultRunner;
  const names = serviceNames(boardDir, { platform, scope, home: opts.home, localAppData: opts.localAppData });
  const actions = [];

  if (platform === "linux") {
    const ctlArgs = scope === "system" ? [] : ["--user"];
    actions.push({ action: "exec", cmd: "systemctl", args: [...ctlArgs, "disable", "--now", names.unitName] });
    actions.push({ action: "remove_file", path: names.unitPath });
    if (!dryRun) {
      try { run("systemctl", [...ctlArgs, "disable", "--now", names.unitName]); } catch {}
      try { fs.unlinkSync(names.unitPath); } catch {}
      try { run("systemctl", [...ctlArgs, "daemon-reload"]); } catch {}
    }
  } else if (platform === "darwin") {
    const domain = scope === "system" ? "system" : `gui/${process.getuid ? process.getuid() : 0}`;
    actions.push({ action: "exec", cmd: "launchctl", args: ["bootout", domain, names.plistPath] });
    actions.push({ action: "remove_file", path: names.plistPath });
    if (!dryRun) {
      try { run("launchctl", ["bootout", domain, names.plistPath]); } catch {}
      try { fs.unlinkSync(names.plistPath); } catch {}
    }
  } else if (platform === "win32") {
    actions.push({ action: "exec", cmd: "schtasks", args: ["/Delete", "/F", "/TN", names.winTaskName] });
    actions.push({ action: "remove_file", path: names.winWrapperPath });
    if (!dryRun) {
      try { run("schtasks", ["/Delete", "/F", "/TN", names.winTaskName]); } catch {}
      try { fs.unlinkSync(names.winWrapperPath); } catch {}
      try { fs.unlinkSync(names.winXmlPath); } catch {}
    }
  }

  if (!dryRun) {
    try { fs.unlinkSync(serviceMetaPath(boardDir)); } catch {}
  }

  return {
    ok: true,
    dryRun,
    names,
    actions,
    warning: "Supervisor service removed; running crew processes were left running unsupervised.",
  };
}

export function serviceStatus(boardDir, opts = {}) {
  const meta = readServiceMeta(boardDir);
  if (!meta) return { installed: false, running: false, serviceId: serviceIdForBoard(boardDir, opts.platform || process.platform) };
  const platform = opts.platform || meta.platform || process.platform;
  const scope = meta.scope || "user";
  const run = typeof opts.run === "function" ? opts.run : defaultRunner;
  let running = false;

  try {
    if (platform === "linux") {
      const ctlArgs = scope === "system" ? [] : ["--user"];
      const out = String(run("systemctl", [...ctlArgs, "is-active", meta.unitName]) || "").trim();
      running = out === "active";
    } else if (platform === "darwin") {
      const out = String(run("launchctl", ["list", meta.label]) || "");
      running = out.includes(meta.label);
    } else if (platform === "win32") {
      const out = String(run("schtasks", ["/Query", "/TN", meta.taskName]) || "");
      running = /Running/i.test(out);
    }
  } catch {
    running = false;
  }

  return {
    installed: true,
    serviceId: meta.serviceId,
    platform,
    scope,
    running,
    envFile: meta.envFile || null,
    installedAt: meta.installedAt || null,
  };
}
