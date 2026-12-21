-- A Discord server Cobblr manages belongs to exactly one workspace (#9912).
-- The workspace's own list of its servers and channels lives in its tenant
-- database (core_integrations_discord_servers); this is the one cross-tenant
-- fact: which workspace a server (guild) is linked to, so a second workspace
-- can never claim it and a lookup by guild never scans tenant databases.
-- Additive.
CREATE TABLE IF NOT EXISTS discord_linked_servers (
  guild_id text PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  linked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  linked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS discord_linked_servers_org_idx ON discord_linked_servers(org_id);
