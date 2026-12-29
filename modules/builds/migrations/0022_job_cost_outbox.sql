-- What a build has cost is told to whoever keeps the books (builds.job.cost_changed).
--
-- One row per build, marked in the same commit as a run that recorded a cost.
-- The event carries the build's whole material cost, read when it is sent, so
-- a retry can never count a run twice.
--
-- manual recovery if this fails partway:
--   drop trigger if exists builds_cost_changed on builds_runs;
--   drop function if exists builds_cost_changed(); drop table if exists builds_cost_outbox;
create table builds_cost_outbox (
  build_id        uuid primary key,
  seq             bigint not null default 1,
  told_seq        bigint not null default 0,
  completed       jsonb not null default '[]'::jsonb,
  attempts        integer not null default 0,
  last_error      text,
  next_attempt_at timestamptz not null default now() + interval '1 minute'
);
create index builds_cost_outbox_due_idx on builds_cost_outbox (next_attempt_at) where told_seq < seq;

create function builds_cost_changed() returns trigger language plpgsql as $$
begin
  insert into builds_cost_outbox (build_id) values (new.build_id)
    on conflict (build_id) do update set seq = builds_cost_outbox.seq + 1, completed = '[]'::jsonb, attempts = 0, next_attempt_at = now() + interval '1 minute';
  return null;
end;
$$;
create trigger builds_cost_changed after insert on builds_runs
  for each row when (jsonb_path_exists(new.consumed, '$[*].unit_cost')) execute function builds_cost_changed();
