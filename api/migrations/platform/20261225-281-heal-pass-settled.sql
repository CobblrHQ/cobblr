-- A heal pass that found a workspace clean remembers it across restarts.
--
-- The settled set lived in process memory, so every deploy reopened every
-- workspace once per heal pass (about 76 of them): at 5,000 workspaces that is
-- half an hour of busy connections after each release, longer than the gap
-- between releases at 20,000. A clean (or unhealable-and-counted) visit is now
-- written here, and the next boot starts from it. A mark older than the
-- pass's recheck window is ignored, so rows that arrive some other way (a
-- restore, an import) are still found, a fortnight at most later.
--
-- Additive: a new table; with no row a pass visits as before.
create table if not exists heal_pass_settled (
  pass        text        not null,
  org_id      uuid        not null references orgs(id) on delete cascade,
  residue     integer     not null default 0,
  settled_at  timestamptz not null default now(),
  primary key (pass, org_id)
);
create index if not exists heal_pass_settled_org_idx on heal_pass_settled (org_id);
