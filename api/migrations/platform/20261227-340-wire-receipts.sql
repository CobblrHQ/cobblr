create table wire_delivery_epoch (
  singleton boolean primary key default true check (singleton),
  starts_at timestamptz not null default now()
);
insert into wire_delivery_epoch(singleton) values (true);

create table wire_event_receipts (
  id uuid primary key,
  org_id uuid not null references orgs(id) on delete cascade,
  event_name text not null,
  root_id uuid not null,
  action_attempts integer not null default 0,
  payload jsonb not null,
  actor jsonb not null,
  occurred_at timestamptz not null default now(),
  bindings jsonb not null,
  chain jsonb,
  prepared boolean not null default false,
  required jsonb not null default '[]',
  status text not null default 'pending',
  error text,
  retry_count integer not null default 0,
  retry_started_at timestamptz,
  next_attempt_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (org_id, id)
);
create index wire_receipts_pending on wire_event_receipts(org_id, created_at) where status in ('pending', 'staged');
create index wire_receipts_attention on wire_event_receipts(org_id, created_at desc) where status in ('failed', 'may_have_run');
create table wire_action_receipts (
  event_id uuid not null references wire_event_receipts(id) on delete cascade,
  recipient text not null,
  operation_id uuid not null,
  replay_safe boolean not null default false,
  status text not null default 'prepared',
  result jsonb,
  context jsonb,
  primary key (event_id, recipient)
);

create table wire_delivery_acks (
  error text,
  event_id uuid not null references wire_event_receipts(id) on delete cascade,
  recipient text not null,
  primary key (event_id, recipient)
);

create index wire_receipts_retry on wire_event_receipts(org_id, next_attempt_at) where status = 'failed';
create index wire_receipts_retention on wire_event_receipts(org_id, updated_at) where status in ('done', 'dismissed', 'failed', 'may_have_run');
create index wire_receipts_root on wire_event_receipts(root_id);
create table wire_delivery_markers (
  id uuid primary key,
  org_id uuid not null references orgs(id) on delete cascade,
  error text,
  acks jsonb not null default '[]'
);
