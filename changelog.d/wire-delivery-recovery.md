---
type: feature
scope: platform
date: 2026-12-25
docs_target: docs/modules/wire-composer.md#Interrupted deliveries
docs_published: 2026-12-31
---
Automations keep a delivery receipt before their actions start. Stock adjustments, package receiving, purchase outboxes and build completion stage deliveries with their business transactions, so a restart between commit and emit does not lose their automations. Interrupted deliveries recover in the workspace sweep; actions that may already have happened are shown for review. Owners and admins can Retry or Dismiss from the automations page or API. The assistant can inspect failures and take the person to their delivery choices. Resolving requires a person because it has no exact Undo. Loop refusals stop their own delivery and keep their activity explanation without failing the original change. Existing automations stay as configured and old events do not recruit new follow-ups.

## docs

Open Automations to see deliveries needing attention and the reason each stopped. Check what happened before Retry: an interrupted action may already have completed. Retry keeps its run key and skips completed actions. Dismiss stops delivery without undoing anything. Loops, deep chains and wide fan-out stop with a reason, including after a restart. Screen refreshes and sensor readings stay live, and upgrading does not replay old activity.

An error that passes is retried with increasing pauses for up to an hour. An action that was refused is not: it waits for a person, so nothing starts hours later by itself. Upstream outboxes retry them on their next attempt. Answered refusals keep the handler's reason instead of being shown as possibly completed. Each automation keeps its failure activity without hiding its peers. Ordinary emits still dispatch if receipt storage is unavailable. Completed and dismissed payloads expire after seven days, unresolved ones after ninety; compact acknowledgement markers prevent late outboxes from repeating actions. Imports share their matching-automation read for the transaction, without exposing its database handle through the tenant accessor.

Restoring a backup does not retry deliveries from the source workspace. Check unfinished work and start any needed follow-up in the restored workspace yourself.
