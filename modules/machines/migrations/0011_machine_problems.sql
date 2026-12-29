-- A machine's problem, kept by the engine on the shared machine record (every
-- machine kind uses it: printers, lasers, CNC and hand-run machines). One row
-- is the whole story of one problem: its words, since when, who reported it,
-- who put the machine back in use and what they did. A problem with no
-- cleared_at is open, and a machine has at most one open at a time.
--
-- Additive: a new table only. A shop-floor client kept this in the record's metadata;
-- the boot heal carries those over.

create table machines_problems (
  id                uuid primary key default gen_random_uuid(),
  machine_id        uuid not null references machines_machines(id) on delete cascade,
  words             text not null,
  since             timestamptz not null default now(),
  reported_by       uuid,
  -- Only for a problem carried over from a shop-floor client, which kept a first name, not a person.
  reported_by_name  text,
  cleared_at        timestamptz,
  cleared_by        uuid,
  what_was_done     text,
  -- Each time someone started work on this machine knowing it was open: [{ user_id, at, what }].
  despite           jsonb not null default '[]'::jsonb,
  -- When an Undo last put it back open; the start above stays the original.
  restored_at       timestamptz,
  carried_from      text,
  created_at        timestamptz not null default now()
);

create unique index machines_problems_one_open on machines_problems (machine_id) where cleared_at is null;
create index machines_problems_machine_since on machines_problems (machine_id, since desc);
