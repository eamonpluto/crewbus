# Storage Engine & Board Layout

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#layout`](../documentation.html#layout)
> - Canonical Markdown Reference: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)

---

## Filesystem Storage Engine

- Board root contains `board.json`, `dm/`, `dm-archive/`, `broadcast/`, `agents/`, `delivered/`, `channels/`, `groups/`, `results/`, `tombstones/`, `pool-state/`, `worker-sessions/`, `sync-state/`, `holds/`, `revoked/`, `artifacts/`, `lessons/`, `index/`, `cursors/`, `locks/`, `pairing/`, `devices/`, and `logs/`.
- Atomic writes: Stream to temporary file and atomically rename into place.
- Experimental SQLite backend notes (`AB_STORAGE=sqlite`).
