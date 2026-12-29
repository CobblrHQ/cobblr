-- "Stop this job": a person stops a job with why, optionally until when, and who may lift it.
-- Not the sales stock reservation (sales_orders.held_at / hold_until), which keeps its meaning.
-- One row is the whole story of one stop; a row with no lifted_at is in force (or has lapsed
-- on its date and is closed the next time anything looks). A job has at most one open stop.
--
-- Additive: a new table only.

create table builds_stops (
  id            uuid primary key default gen_random_uuid(),
  build_id      uuid not null references builds_builds(id) on delete cascade,
  why           text not null,
  -- The day the stop lets go by itself; null = until someone lifts it.
  until_date    date,
  -- Who may lift it besides an admin: anyone who works here, or only the person who stopped it.
  who_may_lift  text not null default 'anyone' check (who_may_lift in ('anyone', 'admin', 'stopper')),
  stopped_by    uuid,
  stopped_at    timestamptz not null default now(),
  lifted_at     timestamptz,
  lifted_by     uuid,
  lifted_note   text,
  created_at    timestamptz not null default now()
);

create unique index builds_stops_one_open on builds_stops (build_id) where lifted_at is null;
create index builds_stops_build_stopped on builds_stops (build_id, stopped_at desc);
