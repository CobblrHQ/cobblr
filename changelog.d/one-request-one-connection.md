---
type: fix
scope: sales, digifab, platform
date: 2026-12-26
---

Shop intake and kiln finishing release their transaction before delivery and keep
progress for a retry. A paced join link saves its pause notice with the pause,
then delivers it through the durable queue.
