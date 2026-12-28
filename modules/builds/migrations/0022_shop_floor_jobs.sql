-- builds: jobs on the shop floor. A planned build that is released becomes a
-- job: it takes a number and its own copy of the routing, and each operation
-- then has a state of its own, counts that move pieces to the next operation,
-- and a history nobody can rewrite.
--
-- A recipe's routing keeps its rows as they are (planned_id null). A job's
-- operations are rows of the same table with planned_id set, so the time and
-- quantity logs serve both. Every reader of a recipe's routing asks for
-- planned_id null.
--
-- manual recovery if this fails partway: every statement can be run again.

alter table builds_planned add column if not exists job_no text;
alter table builds_planned add column if not exists released_at timestamptz;
alter table builds_planned add column if not exists released_by uuid;
-- A portion split off another job: that job, and the operation the pieces left.
alter table builds_planned add column if not exists parent_id uuid references builds_planned(id) on delete cascade;
alter table builds_planned add column if not exists split_at_operation_id uuid;
alter table builds_planned add column if not exists metadata jsonb not null default '{}'::jsonb;
alter table builds_planned add column if not exists customer text;
alter table builds_planned add column if not exists customer_po text;
alter table builds_planned add column if not exists part_label text;
alter table builds_planned add column if not exists spec text;
alter table builds_planned add column if not exists closed_at timestamptz;
-- What another record asked for when this run is made to a revision's recipe: the
-- steps it was priced at, and who it is for. The recipe itself is never touched.
alter table builds_planned add column if not exists asked_plan jsonb;
-- Set when a job closed with fewer than were ordered.
alter table builds_planned add column if not exists short_reason text;
create unique index if not exists builds_planned_job_no_idx on builds_planned (lower(job_no)) where job_no is not null;
create index if not exists builds_planned_parent_idx on builds_planned (parent_id) where parent_id is not null;

alter table builds_operations add column if not exists planned_id uuid references builds_planned(id) on delete cascade;
alter table builds_operations add column if not exists source_operation_id uuid;
-- Minutes to set the operation up once, beside est_minutes for each piece.
alter table builds_operations add column if not exists setup_minutes numeric;
-- Where it is done, by name; resource_* still points at a record when there is one.
alter table builds_operations add column if not exists work_centre text;
alter table builds_operations add column if not exists required_skill text;
alter table builds_operations add column if not exists state_reason text;
alter table builds_operations add column if not exists blocked_by text;
alter table builds_operations add column if not exists state_since timestamptz;
create index if not exists builds_operations_planned_idx on builds_operations (planned_id, seq) where planned_id is not null;
create index if not exists builds_operations_centre_idx on builds_operations (lower(work_centre), status) where planned_id is not null;
-- A recipe's step stays todo, doing, done or skipped. A job's operation is
-- waiting, ready, doing, paused, blocked, done or skipped.
alter table builds_operations drop constraint if exists builds_operations_status_check;
alter table builds_operations add constraint builds_operations_status_check
  check (status in ('todo', 'waiting', 'ready', 'doing', 'paused', 'blocked', 'done', 'skipped'));

-- What happened to a job, one row per change, never updated.
create table if not exists builds_job_events (
  id           uuid primary key default gen_random_uuid(),
  planned_id   uuid not null references builds_planned(id) on delete cascade,
  operation_id uuid references builds_operations(id) on delete cascade,
  kind         text not null,
  from_status  text,
  to_status    text,
  quantity     numeric,
  reason       text,
  user_id      uuid,
  worker_id    text,
  worker_name  text,
  at           timestamptz not null default clock_timestamp()
);
create index if not exists builds_job_events_job_idx on builds_job_events (planned_id, at);

-- Who is working on an operation now, and every spell that ended.
create table if not exists builds_op_clocks (
  id           uuid primary key default gen_random_uuid(),
  planned_id   uuid not null references builds_planned(id) on delete cascade,
  operation_id uuid not null references builds_operations(id) on delete cascade,
  kind         text not null default 'labor' check (kind in ('labor', 'setup')),
  -- The worker, or the signed-in person when no worker was named.
  who          text not null,
  worker_id    text,
  worker_name  text,
  user_id      uuid,
  started_at   timestamptz not null default now(),
  stopped_at   timestamptz check (stopped_at is null or stopped_at >= started_at)
);
create unique index if not exists builds_op_clocks_open_idx on builds_op_clocks (operation_id, who) where stopped_at is null;
create index if not exists builds_op_clocks_job_idx on builds_op_clocks (planned_id);

alter table builds_op_time add column if not exists planned_id uuid references builds_planned(id) on delete cascade;
alter table builds_op_time add column if not exists worker_id text;
alter table builds_op_time add column if not exists worker_name text;
create index if not exists builds_op_time_planned_idx on builds_op_time (planned_id) where planned_id is not null;

alter table builds_op_qty add column if not exists planned_id uuid references builds_planned(id) on delete cascade;
alter table builds_op_qty add column if not exists worker_id text;
alter table builds_op_qty add column if not exists worker_name text;
-- One press is one report: a tablet that asks twice counts once.
alter table builds_op_qty add column if not exists request_key text;
-- A count taken back keeps its row and stops counting.
alter table builds_op_qty add column if not exists voided_at timestamptz;
alter table builds_op_qty add column if not exists voided_by uuid;
create index if not exists builds_op_qty_planned_idx on builds_op_qty (planned_id) where planned_id is not null;
create unique index if not exists builds_op_qty_request_idx on builds_op_qty (request_key, kind) where request_key is not null;

create table if not exists builds_floor_settings (
  id                     integer primary key default 1 check (id = 1),
  -- An operation may start before the one ahead of it has passed any pieces on.
  allow_out_of_sequence  boolean not null default false,
  -- How far past what arrived an operation may report, in percent.
  over_report_pct        numeric not null default 0 check (over_report_pct >= 0 and over_report_pct <= 100),
  -- Past this share of scrap an operation stops until somebody clears it. Null: no limit.
  scrap_limit_pct        numeric check (scrap_limit_pct is null or (scrap_limit_pct >= 0 and scrap_limit_pct <= 100)),
  updated_at             timestamptz not null default now()
);
insert into builds_floor_settings (id) values (1) on conflict do nothing;
