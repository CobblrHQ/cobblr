-- manual recovery if this fails partway:
-- drop table if exists notification_discord_copies;
-- delete from migrations where name = '20261230-344-discord-card-copies.sql';
create table notification_discord_copies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references orgs(id) on delete cascade,
  notification_id uuid not null,
  channel_id text not null,
  message_id text not null,
  subscription_id uuid references notification_subscriptions(id) on delete set null,
  webhook_id text,
  webhook boolean not null default false,
  job_id uuid references core_queue_jobs(id) on delete set null,
  edit jsonb,
  answered_ids text[] not null default '{}',
  checked_at timestamptz not null default now(),
  closed_at timestamptz,
  unique(channel_id, message_id)
);
create index notification_discord_copies_open on notification_discord_copies(org_id)
  where closed_at is null and job_id is null;
