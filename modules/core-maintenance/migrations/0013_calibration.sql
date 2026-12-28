-- A schedule a record must be in date on before it may be used: a gauge's
-- calibration, a cutter's life. Its services are recorded with a result, and a
-- failed one leaves the schedule where it was, so the record stays unusable.
alter table core_maintenance_schedules
  add column if not exists required_for_use boolean not null default false;

alter table core_maintenance_entries
  add column if not exists result text
    constraint core_maintenance_entries_result_known check (result in ('passed', 'failed')),
  -- When the result was written down: two on one day are told apart by it.
  add column if not exists result_at timestamptz;

create index if not exists core_maintenance_schedules_required_idx
  on core_maintenance_schedules (entity_id) where required_for_use;
