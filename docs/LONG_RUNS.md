# Long-Running Tasks Playbook

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#delivery`](../documentation.html#delivery)
> - Canonical Markdown Reference: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)

---

## Long Runs (Multi-Day Tasks)

- Rotate workers in waves; sessions are a cache, the board is the database.
- Use `--checkpoint` to preserve intermediate progress before risky actions.
- Poll digest-first: `crewbus inbox --from <you> --unacked --digest`.
- Re-brief replacement workers on surviving threads.
