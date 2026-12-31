// Supervisor CLI command handlers (R1.4).
// Invoked from bin/crewbus.js via `case "supervisor": return await cmdSupervisor(rest, deps);`

import { RUN_INTERVAL_MS, LEASE_RENEW_MS, LEASE_DIR_TTL_MS } from "./supervisor-constants.js";
import { loadEnvFile, readEnvFile, checkEnvFilePermissions } from "./env-file.js";
import { installService, uninstallService, serviceStatus } from "./service.js";
import {
  acquireLease,
  renewLease,
  releaseLease,
  readLease,
} from "./lease.js";
import {
  resolveManifest,
  rearmManifest,
  adoptManifest,
  setManifestState,
  readManifest,
  updateLane,
} from "./crew-store.js";
import { listProviderLimits } from "./provider-limits.js";
import {
  reconcileOnce,
  writeStatus,
  clearLimitAndUnblock,
  appendJournal,
} from "./supervisor.js";
import { authorizeCheck } from "./identity.js";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseSupArgs(args) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

function checkTokenIfFrom(d, flags, action, requireFrom = false) {
  const from = typeof flags.from === "string" ? flags.from.trim() : "";
  if (requireFrom && !from) {
    die(`--from is required for supervisor ${action}`);
  }
  if (!from) return null;
  const auth = authorizeCheck(d, from, action === "complete" ? "supervise" : "supervise");
  if (!auth || !auth.ok) {
    die((auth && auth.reason) || `unauthorized: ${from} cannot run supervisor ${action}`);
  }
  return from;
}

function printHumanStatus(st) {
  console.log(`Board: ${st.board}`);
  console.log(`Lease: ${st.lease.live ? "live" : "none"}${st.lease.owner && st.lease.owner.pid ? ` (pid ${st.lease.owner.pid})` : ""}`);
  console.log(`Orchestrator: phase=${st.orchestrator.phase} desired=${st.orchestrator.desired} (${st.orchestrator.reason}) pid=${st.orchestrator.pid ?? "-"} attempts=${st.orchestrator.attempts}`);
  const limScopes = Array.isArray(st.providerLimits) ? st.providerLimits : (st.providerLimits && st.providerLimits.scopes) || [];
  if (limScopes.length > 0) {
    console.log("Provider limits:");
    for (const l of limScopes) {
      console.log(`  - ${l.scope}: ${l.state}${l.resetAt ? ` resetAt=${l.resetAt}` : ""}${l.nextProbeAt ? ` nextProbeAt=${l.nextProbeAt}` : ""}`);
    }
  } else {
    console.log("Provider limits: none");
  }
  if (st.crews && st.crews.length > 0) {
    console.log("Crews:");
    for (const c of st.crews) {
      console.log(`  - ${c.id} [${c.state}] (${c.kind}${c.managed ? ", managed" : ""})${c.subject ? ` ${c.subject}` : ""}`);
      for (const ln of c.lanes) {
        console.log(`      ${ln.lane}: phase=${ln.phase} pid=${ln.pid ?? "-"} attempts=${ln.attempts} scope=${ln.quotaScope}${ln.quotaBlockedUntil ? ` blockedUntil=${ln.quotaBlockedUntil}` : ""}`);
      }
    }
  } else {
    console.log("Crews: none");
  }
  if (st.warnings && st.warnings.length > 0) {
    console.log("Warnings:");
    for (const w of st.warnings) console.log(`  ! ${w}`);
  }
}

export async function cmdSupervisor(args, deps = {}) {
  const { pos, flags } = parseSupArgs(args || []);
  const sub = pos[0] || "status";
  const resolveBoard = deps.resolveBoard || (() => flags.board || process.env.CREWBUS_DIR || ".crewbus");
  const d = typeof flags.board === "string" ? flags.board : resolveBoard();

  if (sub === "install") {
    const scope = flags.scope === "system" ? "system" : "user";
    const envFile = typeof flags["env-file"] === "string" ? flags["env-file"] : null;
    if (envFile && !flags["allow-missing-env-file"]) {
      readEnvFile(envFile);
      const warn = checkEnvFilePermissions(envFile);
      if (warn) console.error(`warning: ${warn}`);
    }
    const res = installService(d, {
      scope,
      envFile,
      dryRun: Boolean(flags["dry-run"]),
      printOnly: Boolean(flags["print-only"]),
      noStart: Boolean(flags["no-start"]),
    });
    if (flags["print-only"]) {
      for (const [k, v] of Object.entries(res.artifacts || {})) {
        console.log(`=== ${k} ===\n${v}`);
      }
      return res;
    }
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.dryRun ? "[dry-run] " : ""}Installed supervisor service ${res.names.id} (scope=${scope})`);
    }
    return res;
  }

  if (sub === "uninstall") {
    const scope = flags.scope === "system" ? "system" : "user";
    const res = uninstallService(d, { scope, dryRun: Boolean(flags["dry-run"]) });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.dryRun ? "[dry-run] " : ""}Uninstalled supervisor service ${res.names.id}. ${res.warning}`);
    }
    return res;
  }

  if (sub === "status") {
    const st = writeStatus(d);
    if (flags.json) {
      console.log(JSON.stringify(st, null, 2));
    } else {
      printHumanStatus(st);
    }
    return st;
  }

  if (sub === "limits") {
    const limDoc = listProviderLimits(d);
    const limits = limDoc.scopes || [];
    if (flags.json) {
      console.log(JSON.stringify({ board: d, limits }, null, 2));
    } else if (limits.length === 0) {
      console.log("No active provider limits.");
    } else {
      for (const l of limits) {
        console.log(`${l.scope}\t${l.state}\tresetAt=${l.resetAt || "-"}\tnextProbeAt=${l.nextProbeAt || "-"}`);
      }
    }
    return limits;
  }

  if (sub === "clear-limit") {
    if (flags.from) {
      die("clear-limit is local-operator-only and refuses --from");
    }
    const scope = typeof flags.scope === "string" ? flags.scope.trim() : "";
    if (!scope) {
      die("supervisor clear-limit requires --scope <key>");
    }
    const reason = typeof flags.reason === "string" ? flags.reason : "operator_clear";
    const res = clearLimitAndUnblock(d, scope, { reason });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Cleared limit scope "${scope}" (${reason}). Unblocked ${res.unblocked.length} lane(s).`);
    }
    return res;
  }

  if (sub === "complete") {
    const from = checkTokenIfFrom(d, flags, "complete", true);
    const crewId = typeof flags.crew === "string" ? flags.crew.trim() : "";
    if (!crewId) die("supervisor complete requires --crew <id>");
    const summary = typeof flags.summary === "string" ? flags.summary : null;
    const m = resolveManifest(d, crewId, { by: from, summary, at: new Date().toISOString() });
    appendJournal(d, { type: "crew_completed", crewId, reason: summary || "completed", ok: true });
    console.log(JSON.stringify({ ok: true, crewId, state: m.state }));
    return m;
  }

  if (sub === "stop") {
    checkTokenIfFrom(d, flags, "stop", false);
    const crewId = typeof flags.crew === "string" ? flags.crew.trim() : "";
    if (!crewId) die("supervisor stop requires --crew <id>");
    const reason = typeof flags.reason === "string" ? flags.reason : "operator_stop";
    const m = setManifestState(d, crewId, "stopped", { reason, keepRunning: Boolean(flags["keep-running"]) });
    appendJournal(d, { type: "crew_stopped", crewId, reason, ok: true });
    console.log(JSON.stringify({ ok: true, crewId, state: m.state, keepRunning: Boolean(flags["keep-running"]) }));
    return m;
  }

  if (sub === "resume") {
    checkTokenIfFrom(d, flags, "resume", false);
    const crewId = typeof flags.crew === "string" ? flags.crew.trim() : "";
    if (!crewId) die("supervisor resume requires --crew <id>");
    const m = rearmManifest(d, crewId);
    // Reset lane crash/quota counters without clearing shared provider pauses.
    const full = readManifest(d, crewId);
    if (full && Array.isArray(full.workers)) {
      for (const w of full.workers) {
        if (w && w.name) {
          updateLane(d, crewId, w.name, {
            attempts: 0,
            lastError: null,
            nextAttemptAt: null,
          });
        }
      }
    }
    appendJournal(d, { type: "crew_resumed", crewId, ok: true });
    console.log(JSON.stringify({ ok: true, crewId, state: m.state }));
    return m;
  }

  if (sub === "adopt") {
    checkTokenIfFrom(d, flags, "adopt", false);
    const crewId = typeof flags.crew === "string" ? flags.crew.trim() : "";
    if (!crewId) die("supervisor adopt requires --crew <id>");
    const m = adoptManifest(d, crewId);
    appendJournal(d, { type: "crew_adopted", crewId, ok: true });
    console.log(JSON.stringify({ ok: true, crewId, managed: true }));
    return m;
  }

  if (sub === "run") {
    if (typeof flags["env-file"] === "string") {
      loadEnvFile(flags["env-file"], { override: true });
    }
    const intervalMs = flags.interval ? Number(flags.interval) : RUN_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs < 50) {
      die("--interval must be a number >= 50 (ms)");
    }
    const once = Boolean(flags.once);
    const asJson = Boolean(flags.json);

    let lease = acquireLease(d, { ttlMs: LEASE_DIR_TTL_MS });
    if (!lease || !lease.acquired) {
      if (once) {
        const cur = readLease(d);
        die(`supervisor lease already held${cur && cur.pid ? ` by pid ${cur.pid}` : ""}`);
      }
      if (!asJson) console.log("Supervisor lease held by another leader; waiting in follower mode.");
      while (!lease || !lease.acquired) {
        await sleep(Math.min(intervalMs, 2000));
        lease = acquireLease(d, { ttlMs: LEASE_DIR_TTL_MS });
      }
      if (!asJson) console.log("Acquired supervisor lease; promoting to leader.");
    }

    const owner = lease.owner;
    let stopping = false;
    const onSig = () => {
      stopping = true;
      try { releaseLease(d, owner); } catch {}
    };
    process.once("SIGINT", onSig);
    process.once("SIGTERM", onSig);

    let lastRenew = Date.now();
    try {
      do {
        const now = Date.now();
        if (now - lastRenew >= LEASE_RENEW_MS) {
          renewLease(d, owner, { ttlMs: LEASE_DIR_TTL_MS });
          lastRenew = now;
        }
        try {
          const res = await reconcileOnce(d, { leaseOwner: owner, now });
          if (asJson) {
            console.log(JSON.stringify({ event: "tick", ok: res.ok, leaseLost: res.leaseLost, actions: res.actions.length, warnings: res.warnings }));
          }
          if (res.leaseLost) break;
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          if (asJson) {
            console.log(JSON.stringify({ event: "error", message: msg }));
          } else {
            console.error(`supervisor tick error: ${msg}`);
          }
        }
        if (once || stopping) break;
        await sleep(intervalMs);
      } while (!stopping);
    } finally {
      process.removeListener("SIGINT", onSig);
      process.removeListener("SIGTERM", onSig);
      try { releaseLease(d, owner); } catch {}
    }
    return;
  }

  die(`unknown supervisor subcommand "${sub}"`);
}
