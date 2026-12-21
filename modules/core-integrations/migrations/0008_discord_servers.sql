-- Discord servers a workspace has linked, and the channels Cobblr knows in
-- them (#9912). Additive: nothing here exists until a server is linked.
--
-- A server is linked to ONE workspace (the cross-tenant claim is
-- discord_linked_servers in the platform database); a workspace may link
-- several. A channel row is Cobblr's picture of a Discord channel: the whole
-- server is mirrored so a hand-made channel can be chosen as a destination,
-- but only a row with managed = true is ever changed, and no row is ever
-- deleted in Discord (Cobblr has no way to).
create table core_integrations_discord_servers (
  id                  uuid primary key default gen_random_uuid(),
  guild_id            text not null unique,
  name                text not null,
  linked_by           text,
  permissions         text,
  archive_category_id text,
  last_synced_at      timestamptz,
  last_sync_error     text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

create table core_integrations_discord_channels (
  id          uuid primary key default gen_random_uuid(),
  server_id   uuid not null references core_integrations_discord_servers(id) on delete cascade,
  discord_id  text not null,
  kind        text not null check (kind in ('category', 'text', 'other')),
  name        text not null,
  parent_id   text,
  position    integer not null default 0,
  -- true: Cobblr may rename, move and archive it. 'cobblr' made it; 'handed'
  -- is a channel a person made in Discord and handed over in Setup.
  managed     boolean not null default false,
  managed_by  text check (managed_by in ('cobblr', 'handed')),
  -- What a channel made from a template is for: the template's owner (a
  -- print-update destination) and the one thing it follows (a printer).
  owner_key   text,
  subject_key text,
  archived_at timestamptz,
  gone_at     timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (server_id, discord_id)
);

create unique index core_integrations_discord_channels_subject_idx
  on core_integrations_discord_channels (server_id, owner_key, subject_key)
  where owner_key is not null and subject_key is not null;
