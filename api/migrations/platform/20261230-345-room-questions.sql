-- manual recovery if this fails partway:
-- drop table if exists room_questions;
-- delete from migrations where name = '20261230-345-room-questions.sql';
--
-- A question for whoever stands at the machine (#10292): asked by a module or
-- an assistant, answered once, and told to its asker at least once.
create table room_questions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  key text not null,
  source text not null,
  -- who asked, for an assistant or a script: the person it acts for
  asked_by uuid references users(id) on delete set null,
  subject jsonb,
  sentence text not null,
  detail text,
  answers jsonb not null default '[]'::jsonb,
  scan text,
  image_file_id text,
  urgency text not null check (urgency in ('now', 'soon', 'whenever')),
  -- goes up when the words or the answers change under a standing question
  revision integer not null default 1,
  asked_at timestamptz not null default now(),
  expires_at timestamptz not null,
  state text not null default 'open' check (state in ('open', 'answered', 'expired', 'withdrawn')),
  answer_id text,
  scanned text,
  answered_by uuid references users(id) on delete set null,
  answered_name text,
  closed_at timestamptz,
  -- the outcome's way back to the asker
  delivered_at timestamptz,
  delivery_attempts integer not null default 0,
  next_delivery_at timestamptz,
  delivery_error text
);
create unique index room_questions_one_open on room_questions(org_id, key) where state = 'open';
create index room_questions_open on room_questions(org_id, expires_at) where state = 'open';
create index room_questions_undelivered on room_questions(next_delivery_at)
  where state <> 'open' and delivered_at is null;
create index room_questions_closed on room_questions(closed_at) where state <> 'open';
