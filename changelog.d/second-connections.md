---
type: fix
scope: digifab
date: 2026-12-25
---
Completed prints and jig cycle schedules stopped holding a workspace transaction while updating stock or maintenance. Saving connection routing kept its reads on the same transaction.
