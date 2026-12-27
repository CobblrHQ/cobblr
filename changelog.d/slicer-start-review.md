---
type: security
scope: digifab
date: 2026-12-25
---
Printer starts require current permission after transfer. Slicer submissions and
their queued jobs are saved together.
Slicer starts use the shared bed state and require a person's first confirmation.
A recorded finished print no longer blocks a start after its bed was cleared,
including printers that keep displaying completion without a run identity.
