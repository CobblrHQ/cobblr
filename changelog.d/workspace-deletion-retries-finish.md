---
type: security
scope: workspaces
date: 2026-12-25
---
Workspace deletion resumes from its kept final export after interrupted cleanup and waits for backup publication. It erases the server's database, files, rows and backup folder. Backups in owner-connected storage stay theirs to delete; an unreachable destination does not stop deletion. The settings page, deletion bar, API and assistant name the connected places and explain that those copies stay. Keeping or scheduling a workspace confirms success only before deletion begins. File cleanup requires an exclusive tenant database and confirms removal from the active storage driver.
