---
type: fix
scope: workspaces
date: 2026-12-21
---
Deleting a workspace erases its forwarded email, folder backups and stored files before removing its row. Cleanup that cannot finish stops and is tried again. The final export stays available to its owners under its retention policy.
