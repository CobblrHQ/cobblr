-- Whether a workspace restricts or labels any record, so its connections say
-- who is reading and its tables carry the row policies
-- (api/src/platform/record-access.ts). Off costs a workspace nothing.
-- Additive.
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS record_access_on boolean NOT NULL DEFAULT false;
