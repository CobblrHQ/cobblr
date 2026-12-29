CREATE TABLE IF NOT EXISTS digifab_late_rule_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id uuid NOT NULL REFERENCES digifab_print_rules(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL,
  serial text NOT NULL,
  printer text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz NOT NULL DEFAULT now() + interval '30 seconds',
  delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS digifab_late_rule_posts_due ON digifab_late_rule_posts(ready_at) WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS digifab_late_rule_posts_sent ON digifab_late_rule_posts(delivered_at) WHERE delivered_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS digifab_job_notice_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES digifab_jobs(id) ON DELETE CASCADE,
  notice jsonb NOT NULL,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS digifab_job_notice_outbox_due ON digifab_job_notice_outbox(created_at) WHERE delivered_at IS NULL;

CREATE TABLE IF NOT EXISTS digifab_pending_rule_readings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id text NOT NULL,
  serial text NOT NULL,
  event_key text NOT NULL,
  telemetry jsonb NOT NULL,
  UNIQUE (connection_id, serial, event_key)
);
