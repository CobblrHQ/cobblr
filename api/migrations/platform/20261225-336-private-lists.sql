alter table orgs add column if not exists private_lists_on boolean not null default false;
alter table notifications add column access_subjects text[] not null default '{}';
