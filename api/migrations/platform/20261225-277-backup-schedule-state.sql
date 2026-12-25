-- A backup destination's schedule keeps "tried" apart from "succeeded", so a
-- failed run is retried, counted and told to the owners, and a destination that
-- has not succeeded for two intervals can say it is late. Before this one
-- column (last_run_at) meant both, and a failure advanced the schedule a whole
-- day or week.
--
-- manual recovery if this fails partway:
--   alter table backup_destinations drop column if exists last_success_at, drop column if exists consecutive_failures, drop column if exists late_notified_at;
--   delete from migrations where name = '20261225-277-backup-schedule-state.sql';

alter table backup_destinations
  add column last_success_at       timestamptz,
  add column consecutive_failures  integer not null default 0,
  add column late_notified_at      timestamptz;

update backup_destinations set last_success_at = last_run_at where last_status = 'ok' and last_success_at is null;
