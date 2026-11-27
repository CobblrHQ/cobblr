---
type: fix
scope: core-integrations
date: 2026-11-26
---

When a synced location disappears from Homebox, Snipe-IT or Part-DB, a place you have filled in Cobblr is kept. The sync used to delete the place along with the shelves you made inside it, and the things kept there lost their place. Now the sync stops syncing that place, keeps it with everything in it, and says so in its last run.
