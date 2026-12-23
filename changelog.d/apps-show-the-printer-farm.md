---
type: feature
scope: core-apps
date: 2026-12-17
docs_target: docs/user-guide/apps.md#3.15 Apps (`core-apps`, stock)
docs_published: 2026-12-23
---

Apps can show the printer farm: a card for each printer with its state, progress, temperatures, bed and camera picture, and custom code can read it with cobblr.floor(). An app can look at machines but never start, pause or stop one.

## docs

Apps can show the printer farm. Add the Printer farm block in Configuration, Apps: it draws a card for each printer with its state, the file and progress, temperatures, whether the bed is clear, and its camera picture. Someone who may not see the printers is told so, and an app can only look: it cannot start, pause or stop a machine.
