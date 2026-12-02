# Groups & Member-Scoped Channels

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#layout`](../documentation.html#layout)
> - Canonical Markdown Reference: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)

---

## Groups & Channels

- Group creation: `crewbus group create <name> --add a,b,c`.
- Scoped channels: `grp-<name>` channels permit postings only from members of that group.
- Context isolation: Task-scoped briefs include relevant groups only, preventing cross-task leaks.
