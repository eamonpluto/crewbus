# Codebase Architecture & Modular Split

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#what`](../documentation.html#what)
> - Canonical Markdown Reference: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)

---

## Modular Decomposition

- Monolithic core decomposed into decoupled modules under `bin/lib/`:
  - `spawn.js`, `launch.js`, `mail.js`, `channels.js`, `groups.js`, `identity.js`,
    `sync.js`, `relay.js`, `web.js`, `store.js`, `tokenfile.js`, `kidproc.js`,
    `workbench.js`, `qrcode.js`, `export.js`.
- Zero local circular dependencies; pure acyclic dependency graph.
