-- backup: both columns travel in the whole tenant database dump.
-- The floor job a rework or scrap decision was carried out on, so finishing an
-- interrupted decision reaches the same job and the report says which it was.
alter table quality_ncrs add column if not exists job_id text;
alter table quality_ncrs add column if not exists job_no text;
