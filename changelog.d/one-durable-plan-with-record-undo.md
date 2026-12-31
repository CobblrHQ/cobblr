---
type: feature
scope: ai
date: 2026-12-26
docs_target: docs/modules/mcp-server.md#Taking back a planned record
docs_published: 2026-12-31
---
Scripts keep one durable plan across chat and connected assistants. A plan's
new record keeps its Undo receipt; taking it back separately leaves it alone.
Whole-plan Undo protects later edits. Moving records keeps their private
documents, messages and dismissed suggestions attached.

## docs

A saved plan owns the receipt for each change. Use the plan's Undo for its
created records; a separate take-back names the receipt and leaves them alone.
