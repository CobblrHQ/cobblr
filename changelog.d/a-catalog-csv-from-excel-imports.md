---
type: fix
scope: core-catalogs
date: 2026-12-21
---
A catalog CSV from Excel or a European locale now imports: a repeated id keeps its last row, a byte-order mark and semicolons are understood, and a failed import leaves the catalog as it was.
