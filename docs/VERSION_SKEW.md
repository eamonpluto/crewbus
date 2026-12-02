# Version Skew & Backwards Compatibility

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#changes`](../documentation.html#changes)
> - Canonical Markdown Reference: [`docs/COMPATIBILITY.md`](COMPATIBILITY.md)

---

## Fleet Compatibility

- Capability negotiation via `packages/contracts/board-caps.json`.
- Missing capabilities degrade gracefully with readable CLI warnings, never 500 crashes.
- Legacy token hashing migration and backward-compatible agent roles.
