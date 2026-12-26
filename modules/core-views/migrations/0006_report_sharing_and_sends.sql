-- A saved view as a report: which roles a shared one is for, and who has it
-- sent to them on a schedule.
--
-- shared_roles: null is everyone in the workspace, as every shared view was
-- until now. A list narrows a shared view to those roles (owner and admin
-- always see it). A private view ignores it. Additive and nullable.
alter table core_views_views
  add column shared_roles text[];

-- One schedule per person per view: it is sent to the person who set it, read
-- as that person at the moment of sending.
create table core_views_sends (
  id          uuid primary key default gen_random_uuid(),
  view_id     uuid not null references core_views_views(id) on delete cascade,
  user_id     uuid not null,
  every       text not null check (every in ('day', 'week', 'month')),
  -- week: 0 (Sunday) to 6; month: 1 to 31; day: null.
  on_day      integer,
  hour        integer not null default 8 check (hour between 0 and 23),
  time_zone   text not null default 'UTC',
  next_at     timestamptz not null,
  last_sent_at timestamptz,
  -- A schedule that arrived with an imported view: kept, and sends nothing
  -- until its person saves it.
  off         boolean not null default false,
  last_error  text,
  created_at  timestamptz not null default now(),
  unique (view_id, user_id)
);
create index core_views_sends_due_idx on core_views_sends (next_at);
