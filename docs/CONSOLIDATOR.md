# Consolidator Pattern

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#workflow`](../documentation.html#workflow)
> - Canonical Markdown Reference: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)

---

## Consolidator Pattern

- An observer pattern where a dedicated worker synthesizes and reconciles work from multiple parallel task workers.
- Gathers thread deliverables using `crewbus gather --batch <batch-id>`.
