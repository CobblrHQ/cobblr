---
type: selfhost
scope: operations
date: 2026-12-23
---
Mail sent to a receipts address nobody uses is now counted. The server log says why each one was refused, and `/healthz` shows how many there were in the last hour and since the server started. The sender and the content are not in either.
