-- Additive. Recovery: rerun in the migration transaction.
create table builds_work_centre_rates (
  id uuid primary key default gen_random_uuid(),
  work_centre text not null,
  effective_on date not null,
  labour_rate numeric not null check (labour_rate >= 0),
  machine_rate numeric not null check (machine_rate >= 0),
  setup_rate numeric check (setup_rate >= 0),
  created_at timestamptz not null default clock_timestamp()
);
create index builds_work_centre_rates_day on builds_work_centre_rates (work_centre, effective_on desc, created_at desc);
alter table builds_operations add column cost_rate jsonb;
alter table builds_planned add column outside_cost numeric not null default 0 check (outside_cost >= 0);
alter table builds_planned add column cost_on date not null default current_date;
alter table builds_runs add column planned_id uuid references builds_planned(id) ON DELETE SET NULL;
update builds_planned set cost_on = released_at::date where released_at is not null;
create index builds_runs_job on builds_runs (planned_id) where planned_id is not null;

-- The outbox key is the floor job, or the recipe for a standalone material run.
create or replace function builds_cost_changed() returns trigger language plpgsql as $$
begin
  insert into builds_cost_outbox (build_id) values (coalesce(new.planned_id, new.build_id))
    on conflict (build_id) do update set seq = builds_cost_outbox.seq + 1,
      completed = '[]'::jsonb, attempts = 0, next_attempt_at = now() + interval '1 minute';
  return null;
end;
$$;
create function builds_floor_cost_changed() returns trigger language plpgsql as $$
declare job uuid;
begin
  if tg_table_name = 'builds_planned' then job := new.id;
  else job := new.planned_id; end if;
  if job is not null then
    insert into builds_cost_outbox (build_id) values (job)
      on conflict (build_id) do update set seq = builds_cost_outbox.seq + 1,
        completed = '[]'::jsonb, attempts = 0, next_attempt_at = now() + interval '1 minute';
  end if;
  return null;
end;
$$;
create trigger builds_job_cost_count after insert or update on builds_op_qty
  for each row execute function builds_floor_cost_changed();
create trigger builds_job_cost_time after insert or update on builds_op_time
  for each row execute function builds_floor_cost_changed();
create trigger builds_job_cost_state after update of status, released_at, outside_cost on builds_planned
  for each row when (new.released_at is not null) execute function builds_floor_cost_changed();

create trigger builds_portion_cost_released after insert on builds_planned
  for each row when (new.released_at is not null) execute function builds_floor_cost_changed();
