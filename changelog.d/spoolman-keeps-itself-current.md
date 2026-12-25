---
type: feature
scope: inventory
date: 2026-12-23
docs_target: docs/user-guide/inventory.md#3.1 Inventory
docs_published: 2026-12-25
---

A connected Spoolman now keeps spool weights current by itself, and the Filament list says when they may be old.

## docs

A connected Spoolman is now read by itself about once a minute, so spool weights
move while a print runs. The Filament list says when it was last read, and says
plainly when the server cannot be reached and the weights may be old. Each
connection has a switch, **Read it automatically**, under **Spoolman**. Cobblr
connects from the computer it runs on: self-hosted reaches your own network, a
hosted Cobblr needs a public address. An existing connection needs nothing done.
A weight you correct in Cobblr stays; **Sync** takes Spoolman's number again.
