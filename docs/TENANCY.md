# Multi-Tenancy & Board Partitioning

> **Consolidated Documentation:** This guide has been consolidated into the unified crewbus documentation:
> - Interactive Single-Page Guide: [`documentation.html#trust`](../documentation.html#trust)
> - Canonical Markdown Reference: [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)

---

## Tenancy Boundaries

- One board directory per tenant / trust zone.
- Zero cross-board queries; directory paths strictly enforce data segregation.
