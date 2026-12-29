-- accounting: the chart of accounts, the ledger and its periods.
--
-- The rules that would be expensive to break are held here, not only in the
-- code above: an entry balances, an entry is never changed once posted, and
-- nothing is dated into a closed period. Every later door (an import, an
-- event from another module, a script) meets the same rules.
--
-- manual recovery if this fails partway:
--   drop table if exists accounting_lines, accounting_entries, accounting_periods, accounting_accounts, accounting_settings;
--   drop function if exists accounting_entry_guard(), accounting_never_changes(), accounting_entry_balances(), accounting_period_guard();

create table accounting_settings (
  id            integer primary key default 1 check (id = 1),
  -- 'elsewhere' turns posting off for a shop whose books live in another program.
  books         text not null default 'cobblr' check (books in ('cobblr', 'elsewhere')),
  -- Taken under a row lock by every posting, so entry numbers have no gaps
  -- and a period cannot close while an entry is being written into it.
  last_entry_no integer not null default 0,
  updated_at    timestamptz not null default now()
);
insert into accounting_settings (id) values (1);

create table accounting_accounts (
  id          uuid primary key default gen_random_uuid(),
  number      text not null,
  name        text not null,
  type        text not null check (type in ('asset', 'liability', 'equity', 'income', 'expense')),
  parent_id   uuid references accounting_accounts(id) on delete restrict,
  -- What the platform posts to this account by itself ("receivable"). Renaming
  -- or renumbering an account never breaks the postings that look it up here.
  role        text unique,
  archived    boolean not null default false,
  notes       text,
  metadata    jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index accounting_accounts_number_idx on accounting_accounts (lower(number));

create table accounting_periods (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  starts_on   date not null,
  ends_on     date not null,
  status      text not null default 'open' check (status in ('open', 'closed', 'locked')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check (ends_on >= starts_on),
  exclude using gist (daterange(starts_on, ends_on, '[]') with &&)
);

create table accounting_entries (
  id            uuid primary key default gen_random_uuid(),
  number        integer not null unique,
  entry_date    date not null,
  memo          text not null default '',
  kind          text not null default 'manual',
  -- The money the entry was made in, and the workspace's own at that moment.
  currency      text not null,
  home_currency text not null,
  fx_rate       numeric not null default 1 check (fx_rate > 0),
  -- What it came from, for the way back to it (weak, never a foreign key).
  source_kind   text,
  source_id     text,
  -- One posting per thing that happened: a redelivered event finds this.
  source_key    text unique,
  reverses_id   uuid unique references accounting_entries(id) on delete restrict,
  line_count    integer not null check (line_count >= 2),
  created_by    uuid,
  created_at    timestamptz not null default now()
);
create index accounting_entries_date_idx on accounting_entries (entry_date, number);

create table accounting_lines (
  id          uuid primary key default gen_random_uuid(),
  entry_id    uuid not null references accounting_entries(id) on delete restrict,
  position    integer not null,
  account_id  uuid not null references accounting_accounts(id) on delete restrict,
  debit       numeric not null default 0 check (debit >= 0),
  credit      numeric not null default 0 check (credit >= 0),
  home_debit  numeric not null default 0 check (home_debit >= 0),
  home_credit numeric not null default 0 check (home_credit >= 0),
  memo        text,
  unique (entry_id, position),
  check ((debit = 0) <> (credit = 0)),
  check (debit > 0 or home_debit = 0),
  check (credit > 0 or home_credit = 0)
);
create index accounting_lines_account_idx on accounting_lines (account_id, entry_id);

create function accounting_entry_guard() returns trigger language plpgsql as $$
declare shut text;
begin
  select name into shut from accounting_periods
   where status <> 'open' and new.entry_date between starts_on and ends_on limit 1;
  if shut is not null then
    raise exception 'accounting_period_closed: %', shut;
  end if;
  return new;
end;
$$;
create trigger accounting_entry_guard before insert on accounting_entries
  for each row execute function accounting_entry_guard();

create function accounting_never_changes() returns trigger language plpgsql as $$
begin
  raise exception 'accounting_posted: a posted entry never changes; post a reversing entry instead';
end;
$$;
create trigger accounting_entries_never_change before update or delete on accounting_entries
  for each row execute function accounting_never_changes();
create trigger accounting_lines_never_change before update or delete on accounting_lines
  for each row execute function accounting_never_changes();

-- Judged when the transaction commits, once every line is in. line_count makes
-- a line added to an old entry fail here too, even a pair that balances.
create function accounting_entry_balances() returns trigger language plpgsql as $$
declare entry uuid; wanted integer; got record;
begin
  if tg_table_name = 'accounting_entries' then entry := new.id; else entry := new.entry_id; end if;
  select line_count into wanted from accounting_entries where id = entry;
  select count(*) as n, coalesce(sum(debit), 0) as d, coalesce(sum(credit), 0) as c,
         coalesce(sum(home_debit), 0) as hd, coalesce(sum(home_credit), 0) as hc
    into got from accounting_lines where entry_id = entry;
  if got.n <> wanted or got.d <> got.c or got.hd <> got.hc then
    raise exception 'accounting_unbalanced: % lines of %, debits % and credits %', got.n, wanted, got.d, got.c;
  end if;
  return null;
end;
$$;
create constraint trigger accounting_entry_balances after insert on accounting_entries
  deferrable initially deferred for each row execute function accounting_entry_balances();
create constraint trigger accounting_lines_balance after insert on accounting_lines
  deferrable initially deferred for each row execute function accounting_entry_balances();

create function accounting_period_guard() returns trigger language plpgsql as $$
begin
  if old.status = 'locked' then
    raise exception 'accounting_period_locked: %', old.name;
  end if;
  if tg_op = 'DELETE' then
    if old.status <> 'open' then raise exception 'accounting_period_closed: %', old.name; end if;
    return old;
  end if;
  return new;
end;
$$;
create trigger accounting_period_guard before update or delete on accounting_periods
  for each row execute function accounting_period_guard();

-- The chart a job shop starts with, whatever it makes. Every name and number
-- can be changed; an account with a role is the one the platform posts to.
insert into accounting_accounts (number, name, type, role) values
  ('1000', 'Checking account', 'asset', 'bank'),
  ('1100', 'Accounts receivable', 'asset', 'receivable'),
  ('1200', 'Inventory', 'asset', 'inventory_asset'),
  ('1250', 'Work in process', 'asset', 'wip'),
  ('1500', 'Equipment', 'asset', null),
  ('1590', 'Accumulated depreciation', 'asset', null),
  ('2000', 'Accounts payable', 'liability', 'payable'),
  ('2100', 'Goods received, not billed', 'liability', 'received_not_billed'),
  ('2200', 'Sales tax payable', 'liability', 'sales_tax'),
  ('2300', 'Payroll liabilities', 'liability', null),
  ('2700', 'Loans', 'liability', null),
  ('3000', 'Owner''s equity', 'equity', null),
  ('3100', 'Opening balances', 'equity', 'opening'),
  ('3900', 'Retained earnings', 'equity', 'retained'),
  ('4000', 'Sales', 'income', 'sales_income'),
  ('4100', 'Sales returns', 'income', 'sales_returns'),
  ('5000', 'Cost of goods sold', 'expense', 'cogs'),
  ('5100', 'Materials and supplies', 'expense', 'materials'),
  ('5200', 'Outside services', 'expense', null),
  ('6000', 'Wages', 'expense', null),
  ('6100', 'Rent', 'expense', null),
  ('6200', 'Utilities', 'expense', null),
  ('6300', 'Repairs and maintenance', 'expense', null),
  ('6400', 'Office and software', 'expense', null),
  ('6500', 'Insurance', 'expense', null),
  ('6600', 'Bank and card fees', 'expense', null),
  ('6900', 'Depreciation', 'expense', null);
