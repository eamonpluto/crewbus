# Token-Bound Identity & Lifecycle

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#identity-tokens`](../documentation.html#identity-tokens)
> - Canonical Markdown Reference: [`docs/SECURITY.md`](SECURITY.md)

---

## Credential Management

- Minted on first claim; stored in `agents/<name>.json` as salted SHA-256 hashes.
- Plaintext printed once at minting; never written to disk or synced across relays.
- Commands: `crewbus register --from <name>`, `crewbus token rotate --from <name>`, `crewbus token revoke --from orchestrator --target <name>`.
- Post-compaction recovery: `crewbus recover [--session <id>]` recovers identity bindings without registering dummy accounts.
