-- Work the way the shop already does (#9993 point 4): what a role calls a field
-- or a screen, whether it is drawn, its order, whether the form asks for it and
-- what it starts with; and how the shop lays out what it prints. Presentation
-- only: no stored value, API read or permission depends on either table.
--
-- manual recovery if this fails partway:
--   DROP TABLE IF EXISTS role_field_layouts, print_form_layouts;
--   DELETE FROM migrations WHERE name = '20261225-308-role-layouts-and-print-forms.sql';

create table role_field_layouts (
  org_id      uuid not null references orgs(id) on delete cascade,
  role_key    text not null,
  entity_kind text not null,
  name        text not null,
  layout      jsonb not null default '{}'::jsonb,
  updated_by  uuid references users(id) on delete set null,
  updated_at  timestamptz not null default now(),
  primary key (org_id, role_key, entity_kind, name)
);

create table print_form_layouts (
  org_id     uuid not null references orgs(id) on delete cascade,
  form_id    text not null,
  layout     jsonb not null,
  updated_by uuid references users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (org_id, form_id)
);
