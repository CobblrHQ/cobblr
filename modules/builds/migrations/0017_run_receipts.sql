-- A build run is written down before the stock is asked for (#9990).
--
-- A run used to be recorded after its components were drawn and before its
-- output was added, each in a commit of its own: a restart between them left
-- parts gone with no build to say why, and pressing Build again took them a
-- second time. A run now starts as `pending` with what it asked for (`plan`),
-- the draw carries the run's id as its operation key, and a restart finishes
-- it (the same key replays what was taken) or releases it (the stock said no,
-- so nothing moved). `drawn` is a run whose parts are taken and whose output
-- is still owed, keyed by `output_operation_id`.
--
-- A reversal is a run of its own that names the run it takes back
-- (`reverses_run_id`) and is marked on that run (`reversed_by_run_id`) once it
-- takes back all of it, so Undo undoes exactly that run and never a later one.
-- A run can be taken back in parts, so a reversal also says which part it is
-- (`reversal_seq`: how many reversals of that run were finished before it), and
-- a second press of the same Undo finds the first by that and finishes it.
-- Rows that exist already are done. Additive, with defaults.

alter table builds_runs
  add column if not exists status text not null default 'done',
  add column if not exists plan jsonb,
  add column if not exists output_operation_id uuid not null default gen_random_uuid(),
  add column if not exists output_note text,
  add column if not exists reverses_run_id uuid,
  add column if not exists reversed_by_run_id uuid,
  add column if not exists reversal_seq integer;

create unique index if not exists builds_runs_reverses_once_idx on builds_runs(reverses_run_id, reversal_seq) where reverses_run_id is not null;
create index if not exists builds_runs_unfinished_idx on builds_runs(built_at) where status <> 'done';
