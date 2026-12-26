---
type: fix
scope: inventory
date: 2026-12-25
---
Restored workspaces are checked again by every API. Purchase and import repairs that wait for a restart remain eligible after that restart. Inventory upgrades release their schema lock before filling and indexing search text, so existing parts remain readable. Pending local repair saves and visits finish without preserving pre-restore decisions. Slow module lookups keep one scheduled round in flight.
