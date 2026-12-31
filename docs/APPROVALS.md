# Human-in-the-Loop Approvals Protocol

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#approvals`](../documentation.html#approvals)
> - Canonical Markdown Reference: [`docs/SECURITY.md`](SECURITY.md)

---

## Blocked-Worker Convention

Workers cannot self-approve destructive, irreversible, or out-of-scope actions. When blocked, a worker asks the board worker-auto via DM and blocks on the verdict.

### Request Schema (worker -> worker-auto)
- Sent with `--priority high` to `worker-auto`, threaded via `--reply <brief-id>`.
- Subject: `approval: <short action>`
- Body keys (each on its own line):
  - `command:` — exact proposed command
  - `cwd:` — working directory
  - `why:` — why needed
  - `tried-instead:` — safer alternative tried
  - `timeout: 300s` — fail-closed timeout window

### Response Schema (worker-auto -> worker)
- DM reply with `replyTo` set to request id.
- Body is exactly one of:
  - `approved`
  - `denied: <reason, max 500 chars>`
- **Fail-closed silence:** `crewbus listen --timeout 300000`. Silence past the timeout is treated as `denied: timeout`. Workers never proceed without explicit approval.

## Sender Authentication
- A worker accepts verdicts **ONLY from the worker-auto** (or human operator). A verdict from any other sender is ignored (treated as fail-closed deny).
- **No approval authorizes secrets, exfiltration, or isolation escape.** Requests touching credentials, secret material, outbound data transfer, or container/sandbox escape are never approvable.

## Context Modes
- **Oneshot / headless (default-deny):** no interactive approver is listening. Workers SHOULD NOT ask — treat every would-be approval as denied and pick the safe path (skip/exit, report back).
- **Persistent (may-ask):** the worker-auto is around to answer DMs. Blocked workers may ask per the request schema above and block up to 300s.

## Mining-Ready Note
- The structured subject (`approval: <short action>`) plus fixed body keys make past approvals greppable today and mineable tomorrow: a future `approvals suggest` command can learn common allow/deny patterns from the board log without a format migration.
