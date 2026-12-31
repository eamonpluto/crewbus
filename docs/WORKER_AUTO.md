# Worker-Auto Role & Responsibilities

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#control-plane`](../documentation.html#control-plane)
> - Canonical Markdown Reference: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)

---

## Worker-Auto Identity

- The single control-plane agent on each board.
- Automatically provisioned on spawn/launch as `worker-auto`.
- Governs worker lifecycles, approvals, pairing, and task pooling.
- Freehand harness specification (two-tier outer-harness + native `freehand`
  driver): [`WORKER_AUTO_RESILIENCE_SPEC.md`](WORKER_AUTO_RESILIENCE_SPEC.md).
  In outer-harness mode (subscription CLIs), inner CLIs still inject their own
  system prompt, built-in tools, and compaction threshold.
