---
type: feature
scope: platform
date: 2026-12-26
docs_target: docs/design-decisions/move-between-instances.md#Correcting an assistant's new record
ui: none (uses the existing move action and its Undo)
docs_published: 2026-12-29
---
Assistants can move a record their connection just created to the right list, with missing fields named before moving and Undo afterwards.

## docs

An assistant can correct the list for one record its own connection created
within 24 hours, if nobody else touched it. Other moves need a person. The
move keeps the record and its linked information, names fields the destination
lacks before moving, and offers Undo to put the record back whole.
