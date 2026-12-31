---
type: feature
scope: platform
date: 2026-12-29
docs_target: docs/user-guide/wires.md#Saved follow-ups during an outage
docs_published: 2026-12-31
---

Saved follow-ups survive longer outages with six spaced attempts. Busy saves
cannot exhaust a waiting receiver. Allocation and part automations keep their
transaction-backed events, and Retry hands automation delivery to its own queue.
Two people completing the same planned work at once tell its receivers once.

## docs

A saved follow-up tries at once, then waits 1 minute, 5 minutes, 30 minutes,
2 hours and 8 hours between retries. Healthy receivers continue. After six
failures, History explains the abandoned follow-up once.
