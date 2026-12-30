# Mixed-Harness Crews & Relays

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#control-plane`](../documentation.html#control-plane)
> - Canonical Markdown Reference: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)

---

## Fleet Coordination

- Spawning mixed-harness crews: `--harness claude,opencode,codex`.
- Dynamic model selection per worker: `--model a,b,c`.
- Reasoning selection per worker: `--reasoning low,high`; coordinator
  override `--orchestrator-reasoning <level>`; unset uses harness defaults.
- Weighted relay dispatching and survey queries.
