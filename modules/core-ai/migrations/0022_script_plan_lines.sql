-- A claim outlives its worker. Started lines are never replayed automatically.
create table if not exists core_ai_plan_lines (
  offer_id uuid not null,
  line integer not null,
  user_id uuid not null,
  seen jsonb not null,
  outcome jsonb,
  started_at timestamptz not null default now(),
  primary key (offer_id, line)
);
alter table core_ai_chat_writes add column if not exists plan_offer_id uuid;
alter table core_ai_chat_writes add column if not exists plan_line integer;
alter table core_ai_chat_writes add column if not exists plan_part integer not null default 0;
alter table core_ai_chat_writes add column if not exists plan_undo_state text;
create unique index if not exists core_ai_chat_writes_plan_line
  on core_ai_chat_writes(plan_offer_id, plan_line, plan_part) where plan_offer_id is not null;
