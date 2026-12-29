---
type: selfhost
date: 2026-12-21
---
New settings bound what piles up in the shared database: `INBOUND_EMAIL_BODY_RETENTION_DAYS`, `INBOUND_EMAIL_RETENTION_DAYS`, `QUEUE_DONE_RETENTION_DAYS` and `QUEUE_FAILED_RETENTION_DAYS`, plus the existing `ACTIVITY_LOG_RETENTION_DAYS`, which now runs as one daily batch instead of on one write in a hundred. All are off until set, and Health in the operator console counts what each window would remove before you turn it on.
