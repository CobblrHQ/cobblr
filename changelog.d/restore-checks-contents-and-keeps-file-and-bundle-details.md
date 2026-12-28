---
type: fix
scope: backup-ops
date: 2026-12-26
---
Restores now refuse incomplete indexed backups before changing your workspace,
save file details with restored records, and keep bundle fields attached to
their installed bundle for later updates and removal. A file whose folder is
missing comes back without a folder, with an explanation.
