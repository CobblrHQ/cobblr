---
type: fix
scope: inventory
date: 2026-12-21
---
Stock changes in one safe way: restocking half a kilo keeps the lot about to expire, a count set while someone else uses stock no longer overwrites it, a move between two places can no longer make or lose stock, and Undo takes back only its own change. A build, a cancel, a return and a taken-back receipt are each saved before their stock is touched, so a restart finishes or releases them and never repeats them. Splitting a lot and typing a count into a record now use the same path, and removing an added line takes its stock back
