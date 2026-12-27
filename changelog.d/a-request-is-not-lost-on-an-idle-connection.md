---
type: fix
scope: platform
date: 2026-12-23
---

A request sent just as a busy server closed an idle connection could be lost and show as a failed save; the server now keeps the connection and answers it
