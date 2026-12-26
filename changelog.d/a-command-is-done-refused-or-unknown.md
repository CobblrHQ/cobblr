---
type: feature
scope: digifab
date: 2026-12-23
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
docs_published: 2026-12-26
---

A pause, a stop and the end of a print are recorded when the printer says so, and Cobblr asks how a print ended when its printer did not say

## docs

## The print says what happened

Pause, Stop and Cancel now change a print only when the printer says so. Until then the print says Cobblr is waiting, and if the printer did not answer, it tells you to go and look.

When a printer goes idle without saying how its print ended, the queue asks "How did it end?" with three buttons: It finished, It failed, It was stopped. Material, cost and the bed follow your answer. You can also tell Cobb.

If somebody starts another file at the printer, Cobblr no longer counts it as your print. OctoPrint and Klipper printers name the file they are printing; PrusaLink and Duet printers do not.
