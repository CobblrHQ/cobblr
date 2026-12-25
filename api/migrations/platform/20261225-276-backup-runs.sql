-- What each backup destination uploaded, so retention deletes only that.
-- Before this, Drive and S3 chose what to prune by the shape of a file name
-- (backup-*.zip, or any .zip), which reached another workspace's backups in a
-- shared folder and a person's own archives in a shared bucket.
--
-- manual recovery if this fails partway:
--   drop table if exists backup_runs;
--   delete from migrations where name = '20261225-276-backup-runs.sql';

create table backup_runs (
  id              uuid primary key default gen_random_uuid(),
  destination_id  uuid not null references backup_destinations(id) on delete cascade,
  org_id          uuid not null references orgs(id) on delete cascade,
  ref             text not null,                       -- path / Drive file id / bucket/key, as the driver returned it
  name            text not null,
  size_bytes      bigint,
  created_at      timestamptz not null default now()
);

create index backup_runs_destination_idx on backup_runs (destination_id, created_at desc);
