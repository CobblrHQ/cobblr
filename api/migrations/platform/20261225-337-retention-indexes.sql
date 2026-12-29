-- The retention sweep (platform/retention.ts) deletes by age, in batches, from
-- three shared tables whose only time index leads with something else. Without
-- these each batch reads the whole table. BRIN is enough for activity_log and
-- inbound_emails (rows arrive in time order) and costs almost nothing to keep;
-- the queue's finished jobs are a small slice, so a partial btree. Additive.
CREATE INDEX IF NOT EXISTS activity_log_occurred_at_brin ON activity_log USING brin (occurred_at);
CREATE INDEX IF NOT EXISTS inbound_emails_received_at_brin ON inbound_emails USING brin (received_at);
CREATE INDEX IF NOT EXISTS core_queue_jobs_done_idx ON core_queue_jobs (completed_at) WHERE status = 'done';
CREATE INDEX IF NOT EXISTS core_queue_jobs_failed_idx ON core_queue_jobs (failed_at) WHERE status = 'failed';
