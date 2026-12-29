---
type: improvement
scope: platform
date: 2026-12-28
---

Saved stock changes, machine outcomes, shipments and customer promises now keep
their follow-ups through a server restart. A failed receiver is retried without
repeating acknowledged receivers. Each receiver hears a take-back after its
original change. After six spaced failed attempts, an abandoned follow-up is said
once in History while healthy receivers and later saves continue. Empty queues
are removed, and a save delivers its own records before background backlog.
Shared discussion replies keep the same delivery key when retried.
