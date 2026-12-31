// bin/lib/supervisor-constants.js — single source of defaults/names for the
// deterministic supervisor, durable manifests, and provider-limit recovery.
// Zero-dependency, side-effect-free, Node >= 18.

export const SUPERVISOR_CONTRACT_VERSION = 1;
export const MANIFEST_VERSION = 1;
export const RUNTIME_VERSION = 1;
export const RUN_JOURNAL_VERSION = 1;
export const PROVIDER_LIMITS_VERSION = 1;

export const MANIFEST_STATES = Object.freeze(["active", "completed", "failed", "stopped", "needs_attention"]);
export const MANIFEST_KINDS = Object.freeze(["crew", "worker-auto", "pool", "ad-hoc"]);
export const WORKER_DESIRED_STATES = Object.freeze(["queued", "running", "completed", "stopped"]);
export const LANE_PHASES = Object.freeze([
  "pending", "launching", "running", "exited", "quota_blocked",
  "completed", "stopped", "exhausted", "needs_attention", "uncertain",
]);
export const RUN_PHASES = Object.freeze(["intent", "spawned", "failed", "uncertain"]);
export const RUN_KINDS = Object.freeze(["worker", "worker-auto", "pool-worker"]);
export const PROVIDER_FAILURE_CLASSES = Object.freeze([
  "usage_limit", "quota_exhausted", "auth_error", "configuration_error",
  "session_error", "provider_transient", "unknown_crash",
]);
export const HARD_FAILURE_CLASSES = Object.freeze(["quota_exhausted", "auth_error", "configuration_error", "session_error"]);
export const PROVIDER_RESET_SOURCES = Object.freeze(["explicit", "retry_after", "relative", "clock", "opaque"]);
export const SCOPE_STATES = Object.freeze(["auto_paused", "manual_block"]);
export const SERVICE_SCOPES = Object.freeze(["user", "system"]);

export const DEFAULT_BACKOFF_MS = Object.freeze([5000, 30000, 120000]);
export const DEFAULT_WORKER_AUTO_BACKOFF_MS = Object.freeze([2000, 10000, 30000, 60000, 120000]);
export const DEFAULT_QUOTA_OPAQUE_BACKOFF_MS = Object.freeze([120000, 300000, 900000]);

export const DEFAULT_POLICY = Object.freeze({
  managed: true,
  autoRespawn: true,
  maxLaneRespawns: 3,
  maxTotalRespawns: 24,
  backoffMs: DEFAULT_BACKOFF_MS,
  healthyResetMs: 300000,
  workerAutoMaxRestarts: 5,
  workerAutoBackoffMs: DEFAULT_WORKER_AUTO_BACKOFF_MS,
  resumeSession: true,
  freshFallback: true,
  respectProviderLimits: true,
  quotaAutoResume: true,
  maxQuotaWaitMs: 604800000,
  maxQuotaFailures: 4,
  quotaOpaqueBackoffMs: DEFAULT_QUOTA_OPAQUE_BACKOFF_MS,
  quotaResumeJitterMs: 60000,
  quotaResetGraceMs: 30000,
});

// Bounds keep hostile/corrupt manifests from creating unbounded waits or
// memory use. Values outside these bounds fail manifest validation.
export const POLICY_LIMITS = Object.freeze({
  maxLaneRespawns: { min: 0, max: 1000 },
  maxTotalRespawns: { min: 0, max: 100000 },
  healthyResetMs: { min: 1000, max: 30 * 24 * 3600 * 1000 },
  workerAutoMaxRestarts: { min: 0, max: 1000 },
  maxQuotaWaitMs: { min: 1000, max: 30 * 24 * 3600 * 1000 },
  maxQuotaFailures: { min: 1, max: 1000 },
  quotaResumeJitterMs: { min: 0, max: 3600 * 1000 },
  quotaResetGraceMs: { min: 0, max: 3600 * 1000 },
});
export const MAX_BACKOFF_ARRAY = 16;
export const MAX_BACKOFF_MS = 7 * 24 * 3600 * 1000;

export const SUPPORTED_HARNESSES = Object.freeze(["opencode", "claude", "codex", "grok", "antigravity", "cursor", "qwen", "deepseek", "freehand"]);
export const HARNESS_DEFAULT_SCOPE = Object.freeze({
  claude: "anthropic",
  codex: "openai",
  grok: "xai",
  antigravity: "google",
  cursor: "cursor",
  qwen: "qwen",
  deepseek: "deepseek",
});
export const MODEL_AGNOSTIC_HARNESSES = Object.freeze(["opencode", "freehand"]);
export const QUOTA_SCOPE_RE = /^[a-z0-9._:-]{1,64}$/;

export const LEASE_DIR_TTL_MS = 15000;
export const LEASE_RENEW_MS = 5000;
export const RUN_INTERVAL_MS = 1000;
export const DIR_LOCK_TTL_MS = 30000;
export const DIR_LOCK_POLL_MS = 25;
export const UNCERTAIN_GRACE_MS = 10000;
export const JOURNAL_MAX_BYTES = 1024 * 1024;
export const JOURNAL_KEEP_BYTES = 512 * 1024;
export const RUN_RETENTION = 500;
export const PROVIDER_LIMITS_MAX_BYTES = 1024 * 1024;
export const CLASSIFIER_TAIL_BYTES = 64 * 1024;
export const CLASSIFIER_MAX_LINE_BYTES = 16 * 1024;
export const CLASSIFIER_MESSAGE_MAX = 500;
export const PROVIDER_PAUSE_GRACE_DEFAULT_MS = 30000;

export const SERVICE_ID_LENGTH = 12;
export const SERVICE_DEFAULTS = Object.freeze({
  linuxUserDir: ".config/systemd/user",
  linuxSystemDir: "/etc/systemd/system",
  macUserDir: "Library/LaunchAgents",
  macSystemDir: "/Library/LaunchDaemons",
  restartSec: 2,
  throttleSec: 5,
});

export const SUPERVISOR_CMD_FLAGS = Object.freeze([
  "--crew", "--scope", "--env-file", "--interval", "--summary", "--reason",
]);

export function isQuotaScopeValid(v) {
  return typeof v === "string" && QUOTA_SCOPE_RE.test(v);
}

export function defaultPolicy(overrides = {}) {
  return { ...DEFAULT_POLICY, ...(overrides && typeof overrides === "object" ? overrides : {}) };
}
