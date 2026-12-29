-- Moving a whole business over from another system, practised first.
--
-- Every record a cutover makes keeps the old system's id here, so loading a
-- newer export changes that record in place instead of making a second one, and
-- the days between the practice and the real move cost nothing.

create table if not exists core_import_sources (
  -- The old system, as the person calls it.
  name       text primary key,
  -- Which tab is which sheet, and which heading is which column.
  mapping    jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists core_import_external_ids (
  source      text not null,
  entity      text not null,
  external_id text not null,
  -- The record it became. Written before the record is, so a load cut off
  -- between the two carries on with the same id.
  record_id   text not null,
  -- What was last loaded: { values, lines }. Null until a load finished.
  loaded      jsonb,
  loaded_hash text,
  -- The last run that read it, and what that run did.
  run_id      uuid,
  outcome     text check (outcome in ('created', 'updated', 'unchanged', 'refused')),
  problem     text,
  updated_at  timestamptz not null default now(),
  primary key (source, entity, external_id)
);
create index if not exists core_import_external_ids_run_idx on core_import_external_ids (run_id, entity);
create index if not exists core_import_external_ids_record_idx on core_import_external_ids (record_id);

create table if not exists core_import_cutover_runs (
  id           uuid primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  created_by   uuid,
  source       text not null,
  -- practice: into a copy workspace. real: into this one.
  mode         text not null check (mode in ('practice', 'real')),
  -- The workspace the records go to; a practice's copy, once it is made.
  target_org   uuid,
  target_slug  text,
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  filenames    jsonb not null default '[]'::jsonb,
  -- Which records it loaded, by content, so a practice speaks only for the
  -- files and columns it was run with.
  fingerprint  text,
  -- The records to load; emptied when the run finishes.
  work         jsonb,
  report       jsonb,
  error        text,
  finished_at  timestamptz,
  -- When a practice's copy was thrown away.
  discarded_at timestamptz
);
-- One load at a time from one source, whoever asks.
create unique index if not exists core_import_cutover_runs_one_idx on core_import_cutover_runs (source) where status in ('queued', 'running');
create index if not exists core_import_cutover_runs_created_idx on core_import_cutover_runs (created_at desc);
