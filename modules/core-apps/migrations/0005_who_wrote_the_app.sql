-- Who wrote each version of an app, and whether its custom code is held for
-- the owner (#9920). Additive: every column has a default, so an app that
-- exists today is unchanged. An existing app was made by a person in the
-- editor (or came with a bundle), so its code counts as allowed:
-- code_held defaults to false.
--
--   authored_by    the current version's author: { kind: "person" | "assistant"
--                  | "mcp" | "token", name, user_id, user_name }. Null on a row
--                  that predates this (a person, in the editor).
--   code_held      the app's custom code was written or changed by an assistant
--                  and runs only for the workspace owner until they allow it.
--   code_allowed_* who allowed it for everyone, and when.
--
-- manual recovery if this fails partway (per-tenant DB; the runner tracks
-- applied files in the tenant's own `migrations` table as
-- `tenant <orgId> / module core-apps::0005_who_wrote_the_app.sql`):
--   ALTER TABLE core_apps_apps DROP COLUMN authored_by, DROP COLUMN authored_at,
--     DROP COLUMN code_held, DROP COLUMN code_allowed_by, DROP COLUMN code_allowed_at;
--   DROP TABLE core_apps_app_versions;
--   DELETE FROM migrations WHERE name LIKE '%module core-apps::0005_who_wrote_the_app.sql';
alter table core_apps_apps add column if not exists authored_by jsonb;
alter table core_apps_apps add column if not exists authored_at timestamptz;
alter table core_apps_apps add column if not exists code_held boolean not null default false;
alter table core_apps_apps add column if not exists code_allowed_by uuid;
alter table core_apps_apps add column if not exists code_allowed_at timestamptz;

-- One row per saved version, so "who wrote this one" is never lost to the next.
create table if not exists core_apps_app_versions (
  id          uuid primary key default gen_random_uuid(),
  app_slug    text not null,
  version     integer not null,
  authored_by jsonb not null,
  change      text not null default 'updated',
  code_changed boolean not null default false,
  authored_at timestamptz not null default now(),
  unique (app_slug, version)
);
create index if not exists core_apps_app_versions_slug_idx on core_apps_app_versions(app_slug);
