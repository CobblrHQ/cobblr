---
type: fix
scope: digifab
date: 2026-12-17
---

A Bambu print cancelled before it started no longer shows in print history as completed. Where the printer itself reports the same task stopped at layer 0 with no start time, it is cancelled with 0 g and 0 s; a Bambu status Cobblr does not know is shown as unknown rather than completed; and a failed or cancelled print no longer reports the slicer's estimated filament and time as used.
