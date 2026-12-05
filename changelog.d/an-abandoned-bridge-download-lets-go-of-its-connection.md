---
type: fix
scope: edge
date: 2026-12-05
---
A bridge download that the caller stopped halfway now closes its connection to the release server, instead of holding it open until the server ran out of connections.
