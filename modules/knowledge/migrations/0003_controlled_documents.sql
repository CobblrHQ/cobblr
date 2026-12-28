-- Controlled documents: an entry can be put under revision control. Its text is
-- then written as a revision, approved, and only the released revision's text is
-- on the entry, so everything that reads an entry (search, a label, an
-- assistant, a panel on a job) reads what was approved and nothing else.
--
-- The two rules somebody would be hurt by breaking are held by the database, not
-- by whoever writes next:
--   1. what was sent for approval never changes afterwards;
--   2. a controlled entry's text is its released revision's text.
--
-- Additive: every existing entry stays an ordinary, uncontrolled one.
--
-- manual recovery if this fails partway:
--   DROP TABLE IF EXISTS knowledge_attachments, knowledge_acknowledgements, knowledge_readers, knowledge_revisions CASCADE;
--   DROP TRIGGER IF EXISTS knowledge_entries_text_is_released ON knowledge_entries;
--   DROP FUNCTION IF EXISTS knowledge_revision_kept(), knowledge_entry_text_is_released();
--   ALTER TABLE knowledge_entries DROP COLUMN controlled, DROP COLUMN doc_status, DROP COLUMN rev, DROP COLUMN effective_date, DROP COLUMN current_revision_id, DROP COLUMN read_by;
--   DELETE FROM migrations WHERE name LIKE '%module knowledge::0003_controlled_documents.sql';

alter table knowledge_entries
  add column if not exists controlled          boolean not null default false,
  -- null while uncontrolled; the document's own state, not a revision's.
  add column if not exists doc_status          text check (doc_status in ('unreleased', 'released', 'obsolete')),
  add column if not exists rev                 text,
  -- A calendar day, YYYY-MM-DD, kept as text so no driver turns it into a moment.
  add column if not exists effective_date      text check (effective_date ~ '^\d{4}-\d{2}-\d{2}$'),
  add column if not exists current_revision_id uuid,
  add column if not exists read_by             text not null default 'nobody' check (read_by in ('nobody', 'everyone', 'named'));

create index if not exists knowledge_entries_controlled_idx on knowledge_entries (doc_status) where controlled;

create table knowledge_revisions (
  id             uuid primary key default gen_random_uuid(),
  entry_id       uuid not null references knowledge_entries(id) on delete cascade,
  seq            integer not null,                 -- order; the label can be anything
  rev            text not null,                    -- "A", "B", "4.1"
  title          text not null,
  body           text,
  image_path     text,
  change_notes   text,
  -- approved: released on a later day (effective_date); then it becomes released.
  status         text not null default 'draft' check (status in ('draft', 'in_review', 'approved', 'released', 'obsolete')),
  effective_date text check (effective_date ~ '^\d{4}-\d{2}-\d{2}$'),
  -- False for a change nobody has to read again (a typo): earlier reading still counts.
  read_again     boolean not null default true,
  created_by     uuid,
  submitted_by   uuid,
  submitted_at   timestamptz,
  asked_person   text,                             -- whom the approval was asked of, when named
  returned_note  text,
  approved_by    uuid,
  approved_at    timestamptz,
  approval_note  text,
  released_at    timestamptz,
  obsoleted_at   timestamptz,
  -- The workspace's own fields: open after a release too, as they are not the text.
  metadata       jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (entry_id, seq)
);
create unique index knowledge_revisions_label_idx on knowledge_revisions (entry_id, lower(rev));
create unique index knowledge_revisions_one_released_idx on knowledge_revisions (entry_id) where status = 'released';
create unique index knowledge_revisions_one_open_idx on knowledge_revisions (entry_id) where status in ('draft', 'in_review', 'approved');
create index knowledge_revisions_due_idx on knowledge_revisions (effective_date) where status = 'approved';

-- Who has to read a document, when it is not everyone. A person is an entry on
-- the workspace's People list ('person'), or any record that stands for one.
create table knowledge_readers (
  entry_id    uuid not null references knowledge_entries(id) on delete cascade,
  reader_kind text not null,
  reader_id   text not null,
  reader_name text not null,
  created_at  timestamptz not null default now(),
  primary key (entry_id, reader_kind, reader_id)
);

create table knowledge_acknowledgements (
  id              uuid primary key default gen_random_uuid(),
  entry_id        uuid not null references knowledge_entries(id) on delete cascade,
  revision_id     uuid not null references knowledge_revisions(id) on delete cascade,
  reader_kind     text not null,
  reader_id       text not null,
  -- As it was that day: a training record outlives the person's place on the list.
  reader_name     text not null,
  recorded_by     uuid,
  acknowledged_at timestamptz not null default now(),
  unique (revision_id, reader_kind, reader_id)
);
create index knowledge_acknowledgements_reader_idx on knowledge_acknowledgements (reader_kind, reader_id);
create index knowledge_acknowledgements_entry_idx on knowledge_acknowledgements (entry_id);

-- The records a document is for: a part, a job, an operation, a work centre.
create table knowledge_attachments (
  entry_id     uuid not null references knowledge_entries(id) on delete cascade,
  target_kind  text not null,
  target_id    text not null,
  target_title text not null,
  created_by   uuid,
  created_at   timestamptz not null default now(),
  primary key (entry_id, target_kind, target_id)
);
create index knowledge_attachments_target_idx on knowledge_attachments (target_id, target_kind);

create or replace function knowledge_revision_kept() returns trigger language plpgsql as $$
begin
  if old.status <> 'draft' and (new.title, new.body, new.image_path, new.rev, new.change_notes, new.entry_id, new.seq)
     is distinct from (old.title, old.body, old.image_path, old.rev, old.change_notes, old.entry_id, old.seq) then
    raise exception 'Revision % was sent for approval and its text can no longer change. Take it back to a draft, or start a new revision.', old.rev;
  end if;
  return new;
end $$;
create trigger knowledge_revisions_kept before update on knowledge_revisions
  for each row execute function knowledge_revision_kept();

create or replace function knowledge_entry_text_is_released() returns trigger language plpgsql as $$
declare r knowledge_revisions%rowtype;
begin
  if not new.controlled then return new; end if;
  select * into r from knowledge_revisions where id = new.current_revision_id and entry_id = new.id and status = 'released';
  if not found then
    if new.current_revision_id is not null or new.body is not null or new.image_path is not null then
      raise exception '% has no released revision, so it has no text to show.', new.title;
    end if;
  elsif (new.title, new.body, new.image_path) is distinct from (r.title, r.body, r.image_path) then
    raise exception '% is a controlled document. Start a revision to change it.', new.title;
  end if;
  return new;
end $$;
create trigger knowledge_entries_text_is_released before update on knowledge_entries
  for each row execute function knowledge_entry_text_is_released();
