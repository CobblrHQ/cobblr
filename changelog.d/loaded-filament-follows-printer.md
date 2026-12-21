---
type: feature
scope: digifab
date: 2026-12-18
docs_target: docs/user-guide/digifab.md#3.19 Digital Fabrication (`digifab`, stock)
docs_published: 2026-12-21
---

A printer now keeps its own Loaded filament and every print is counted against it: an empty tray takes its spool off, a new filament loads the matching spool or asks you to pick one, every print that ends on a Bambu printer draws from the spools loaded on it whoever started it, a Duet or Klipper job draws the length its firmware counted, and a load's purge and a print's prime line count as use.

## docs

The Loaded filament panel on a printer shows what the printer says each tray holds under each slot. When a tray changes, the spool follows it, or a notification asks which spool it is. Every print that ends on a Bambu printer draws from the spools loaded on it, and a Duet or Klipper job draws the length its firmware counted. The panel also has Purge on load (g) and Prime line (g) for that printer; set 0 to count none.
