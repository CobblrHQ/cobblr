---
type: fix
scope: platform
date: 2026-12-26
---

Board preparation, serial allocation, document renewal and offer transfers
release their database connection before delivering work to another module.
Interrupted deliveries retain their intended operation and reuse the original
stock record, private document or offered copy when retried.
