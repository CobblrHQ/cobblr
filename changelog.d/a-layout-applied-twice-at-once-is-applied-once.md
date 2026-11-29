---
type: fix
scope: core-locations
date: 2026-11-29
---

Applying a layout from two tabs at once (or from the page while Cobb applies it) no longer makes its planned racks twice, leaving one set that Undo could not take away. The second Apply waits for the first and says the layout has already been applied; Undo of a layout waits the same way.
