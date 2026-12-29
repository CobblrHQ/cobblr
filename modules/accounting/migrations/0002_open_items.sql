-- accounting: what customers owe and what is owed to vendors, item by item.
--
-- Every invoice, bill, credit, payment and refund is one item with one entry in
-- the ledger. An application matches an item that is owed to one that settles
-- it. What is open is never stored: it is the total less the applications, so
-- the items always add up to the control account they post to.
--
-- manual recovery if this fails partway:
--   drop table if exists accounting_applications, accounting_items;
--   drop function if exists accounting_item_guard(), accounting_application_guard(), accounting_application_undo_guard();
--   alter table accounting_settings drop column if exists starts_on, drop column if exists last_credit_no;
--   delete from accounting_accounts where role = 'exchange';

alter table accounting_settings
  -- Nothing another module reports from before this day is posted: it is in the opening balances.
  -- The day that has come everywhere (UTC-12), as papers are dated for a shop with no known time zone:
  -- the database's own day can be a day ahead of the first invoice, which would then be left out.
  add column starts_on date not null default (now() at time zone 'Etc/GMT+12')::date,
  add column last_credit_no integer not null default 0;

insert into accounting_accounts (number, name, type, role)
  values ((select case when exists (select 1 from accounting_accounts where number = '6950') then '6950-FX' else '6950' end), 'Exchange differences', 'expense', 'exchange');

create table accounting_items (
  id            uuid primary key default gen_random_uuid(),
  side          text not null check (side in ('receivable', 'payable')),
  kind          text not null check (kind in ('invoice', 'bill', 'credit', 'payment', 'refund')),
  -- True for what is owed (an invoice, a bill, a refund paid out), false for what settles it.
  owed          boolean not null generated always as (kind in ('invoice', 'bill', 'refund')) stored,
  number        text not null default '',
  -- The customer or vendor: their id where there is one, else their name.
  party_key     text not null,
  party_id      uuid,
  party_name    text not null,
  party_address text,
  item_date     date not null,
  due_on        date,
  currency      text not null,
  fx_rate       numeric not null default 1 check (fx_rate > 0),
  subtotal      numeric not null,
  tax           numeric not null default 0,
  total         numeric not null check (total > 0),
  home_total    numeric not null check (home_total >= 0),
  memo          text not null default '',
  method        text,
  -- The order it is about, in the module that has it (weak, never a foreign key).
  order_ref     uuid,
  source_kind   text,
  source_id     text,
  source_key    text unique,
  entry_id      uuid not null unique references accounting_entries(id) on delete restrict,
  void_entry_id uuid unique references accounting_entries(id) on delete restrict,
  voided_on     date,
  created_by    uuid,
  created_at    timestamptz not null default now(),
  check ((side = 'receivable' and kind <> 'bill') or (side = 'payable' and kind <> 'invoice')),
  check ((void_entry_id is null) = (voided_on is null))
);
create index accounting_items_party_idx on accounting_items (side, party_key, item_date);
create index accounting_items_order_idx on accounting_items (order_ref) where order_ref is not null;

create table accounting_applications (
  id           uuid primary key default gen_random_uuid(),
  owed_id      uuid not null references accounting_items(id) on delete restrict,
  settles_id   uuid not null references accounting_items(id) on delete restrict,
  amount       numeric not null check (amount > 0),
  -- The same amount in the workspace's own currency at each item's rate. They
  -- differ only across currencies, and entry_id posts that difference.
  home_owed    numeric not null check (home_owed >= 0),
  home_settles numeric not null check (home_settles >= 0),
  applied_on   date not null,
  undone_on    date,
  entry_id     uuid references accounting_entries(id) on delete restrict,
  created_by   uuid,
  created_at   timestamptz not null default now(),
  check (home_owed = home_settles or entry_id is not null),
  check (undone_on is null or undone_on >= applied_on)
);
create index accounting_applications_owed_idx on accounting_applications (owed_id);
create index accounting_applications_settles_idx on accounting_applications (settles_id);

create function accounting_application_guard() returns trigger language plpgsql as $$
declare o accounting_items; s accounting_items; used record;
begin
  -- Both rows, in id order, so two people applying at once wait for each other.
  perform 1 from accounting_items where id in (new.owed_id, new.settles_id) order by id for update;
  select * into o from accounting_items where id = new.owed_id;
  select * into s from accounting_items where id = new.settles_id;
  if not o.owed or s.owed or o.side <> s.side or o.party_key <> s.party_key or o.currency <> s.currency
     or o.void_entry_id is not null or s.void_entry_id is not null then
    raise exception 'accounting_cannot_apply';
  end if;
  select coalesce(sum(amount), 0) as a, coalesce(sum(home_owed), 0) as h into used
    from accounting_applications where owed_id = o.id and undone_on is null;
  if used.a + new.amount > o.total or used.h + new.home_owed > o.home_total then raise exception 'accounting_over_applied'; end if;
  select coalesce(sum(amount), 0) as a, coalesce(sum(home_settles), 0) as h into used
    from accounting_applications where settles_id = s.id and undone_on is null;
  if used.a + new.amount > s.total or used.h + new.home_settles > s.home_total then raise exception 'accounting_over_applied'; end if;
  return new;
end;
$$;
create trigger accounting_application_guard before insert on accounting_applications
  for each row execute function accounting_application_guard();

create function accounting_application_undo_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' or old.undone_on is not null or new.undone_on is null
     or to_jsonb(new) - 'undone_on' <> to_jsonb(old) - 'undone_on' then
    raise exception 'accounting_posted: an application is undone, never changed';
  end if;
  return new;
end;
$$;
create trigger accounting_application_undo_guard before update or delete on accounting_applications
  for each row execute function accounting_application_undo_guard();

create function accounting_item_guard() returns trigger language plpgsql as $$
begin
  -- A payment's number is its check's, which changes when the check is printed again.
  -- `owed` is worked out after this runs, so it reads as empty here.
  if tg_op = 'UPDATE' and old.kind = 'payment' and to_jsonb(new) - 'number' - 'owed' = to_jsonb(old) - 'number' - 'owed' then return new; end if;
  -- Someone first known only by name (an opening balance) turned out to be a customer or vendor with a record.
  if tg_op = 'UPDATE' and old.party_id is null and new.party_id is not null and new.party_key = new.party_id::text
     and to_jsonb(new) - 'party_key' - 'party_id' - 'owed' = to_jsonb(old) - 'party_key' - 'party_id' - 'owed' then return new; end if;
  if tg_op = 'DELETE' or old.void_entry_id is not null or new.void_entry_id is null
     or to_jsonb(new) - 'void_entry_id' - 'voided_on' - 'owed' <> to_jsonb(old) - 'void_entry_id' - 'voided_on' - 'owed' then
    raise exception 'accounting_posted: an item is voided, never changed';
  end if;
  if exists (select 1 from accounting_applications where (owed_id = old.id or settles_id = old.id) and undone_on is null) then
    raise exception 'accounting_still_applied';
  end if;
  return new;
end;
$$;
create trigger accounting_item_guard before update or delete on accounting_items
  for each row execute function accounting_item_guard();

create table accounting_payment_requests (
  id uuid primary key,
  input text not null,
  result text not null
);
