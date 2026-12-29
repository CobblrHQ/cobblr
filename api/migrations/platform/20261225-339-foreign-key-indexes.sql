-- Deleting a user, or a workspace, makes Postgres look for the rows that name
-- them in every table with a foreign key to it. These tables grow and had no
-- index starting on the column, so each delete read the whole table and got
-- slower with the size of the server (DATA-26). Additive: indexes only.
CREATE INDEX IF NOT EXISTS activity_log_user_idx ON activity_log (user_id);
CREATE INDEX IF NOT EXISTS feedback_org_idx ON feedback (org_id);
CREATE INDEX IF NOT EXISTS feedback_user_idx ON feedback (user_id);
CREATE INDEX IF NOT EXISTS vault_events_org_idx ON vault_events (org_id);
CREATE INDEX IF NOT EXISTS vault_events_user_idx ON vault_events (user_id);
CREATE INDEX IF NOT EXISTS share_view_sessions_org_idx ON share_view_sessions (org_id);
CREATE INDEX IF NOT EXISTS share_view_sessions_target_user_idx ON share_view_sessions (target_user_id);
