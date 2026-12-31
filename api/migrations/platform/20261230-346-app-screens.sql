-- A wall screen paired to one app (#10295), what its owner lets it do for
-- which machines (#10302), and the one-time confirmations its presses need.
-- The pairing itself is the station's (station_device_requests): the code, the
-- poll key and the claim are one mechanism, and `ask` carries what the owner
-- chose for an app screen from the approval to the claim. Additive.
alter table station_device_requests add column if not exists ask jsonb;

-- One row per paired screen, keyed by the token it holds. Revoking the token
-- ends the screen; the row stays with it for the history that names it.
create table if not exists app_screens (
  token_id          uuid primary key references api_tokens(id) on delete cascade,
  org_id            uuid not null references orgs(id) on delete cascade,
  app_slug          text not null,
  name              text not null,
  approved_by       uuid not null references users(id) on delete cascade,
  -- What the owner ticked: {"actions":[{action_id, machines:[{id,name}]}], "answer":bool}.
  allowed           jsonb not null default '{"actions":[],"answer":false}',
  -- The app's code and buttons as the owner allowed them; anything else holds.
  allowed_signature text not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists app_screens_org on app_screens (org_id, app_slug);
create index if not exists app_screens_approved_by on app_screens (approved_by);

-- A confirmation the Player drew: single use, short-lived, and good for one
-- action on one machine with one set of arguments. Only hashes are kept.
create table if not exists app_screen_confirmations (
  id          uuid primary key default gen_random_uuid(),
  token_id    uuid not null references app_screens(token_id) on delete cascade,
  key_hash    text not null unique,
  bound_hash  text not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);
create index if not exists app_screen_confirmations_token on app_screen_confirmations (token_id);
create index if not exists app_screen_confirmations_expires on app_screen_confirmations (expires_at);
