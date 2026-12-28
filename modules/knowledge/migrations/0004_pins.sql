-- A record (a job, an operation) is released against the revision of each controlled document that was
-- in force for its part that day, and keeps that revision: a later one never moves it by itself.
-- When a newer revision is released the pin says so, and a person decides to move to it or to carry on
-- with the pinned one, with a reason. Additive: nothing existing changes.
--
-- manual recovery if this fails partway:
--   DROP TABLE IF EXISTS knowledge_pins;
--   DELETE FROM migrations WHERE name LIKE '%module knowledge::0004_pins.sql';

create table knowledge_pins (
  id            uuid primary key default gen_random_uuid(),
  target_kind   text not null,
  target_id     text not null,
  target_title  text not null,
  entry_id      uuid not null references knowledge_entries(id) on delete cascade,
  revision_id   uuid not null references knowledge_revisions(id) on delete cascade,
  -- As they were the day it was pinned: the label, the file and the page a screen opens.
  rev           text not null,
  doc_title     text not null,
  doc_code      text,
  category      text,
  file          text,
  page          text,
  pinned_by     uuid,
  pinned_at     timestamptz not null default now(),
  -- What was decided about a newer revision: the newer revision it was about, what, why, who.
  decided_revision_id uuid references knowledge_revisions(id) on delete cascade,
  decision      text check (decision in ('keep', 'move')),
  decision_reason text,
  decided_by    uuid,
  decided_at    timestamptz,
  unique (target_kind, target_id, entry_id)
);
create index knowledge_pins_target_idx on knowledge_pins (target_id, target_kind);
create index knowledge_pins_entry_idx on knowledge_pins (entry_id);
