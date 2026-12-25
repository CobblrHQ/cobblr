---
type: fix
scope: backup
date: 2026-12-21
---
Scheduled backups now keep their promises: the folder destination refuses a folder an update would erase, retention deletes only what that destination uploaded, a backup that cannot read a file fails and names it, and a failed or late backup is retried and told to the workspace's owners.
