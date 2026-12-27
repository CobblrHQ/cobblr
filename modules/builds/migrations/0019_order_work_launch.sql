-- Additive: 57 is 40 above the previous highest Builds migration, 17.
alter table builds_planned add column if not exists launch_key text;
alter table builds_planned add column if not exists launch_receipt text;
create unique index if not exists builds_planned_launch_key on builds_planned(launch_key) where launch_key is not null;
alter table builds_planned add column if not exists launch_baseline jsonb;
