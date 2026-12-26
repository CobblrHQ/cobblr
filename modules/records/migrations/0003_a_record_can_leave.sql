-- A record can be sold, given away or thrown out without being deleted: it
-- leaves the lists, its history stays, and bringing it back is one tap
-- (platform:mark-gone / bring-back, record-lifecycle.md). Additive: every
-- existing record is kept.
alter table records_records add column if not exists archived boolean not null default false;
