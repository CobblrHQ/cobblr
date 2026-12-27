-- Additive: 317 is 40 above the previous platform maximum, 277.
alter table org_memberships drop constraint if exists org_memberships_role_check;
alter table org_memberships add constraint org_memberships_role_check check (role in ('owner','admin','editor','operator','member','guest','viewer'));
alter table workspace_invites drop constraint if exists workspace_invites_role_check;
alter table workspace_invites add constraint workspace_invites_role_check check (role in ('owner','admin','editor','operator','member','guest','viewer'));
alter table orgs add column if not exists viewer_money boolean not null default false;
alter table orgs add column if not exists viewer_personal boolean not null default false;
