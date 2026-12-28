-- A customer as a relationship, not a name and an address (job shop part 8).
-- Terms, tax status and credit limit sit on the customer; the people, the
-- places and the notes (with who wrote them, when, and the day to follow up)
-- are rows of their own.

alter table sales_customers add column if not exists payment_terms text;
alter table sales_customers add column if not exists tax_status text not null default 'taxable';
alter table sales_customers add column if not exists tax_exempt_number text;
alter table sales_customers add column if not exists credit_limit numeric(14, 2);
alter table sales_customers add column if not exists required_specs text;
alter table sales_customers add column if not exists certificate_template text;
alter table sales_customers drop constraint if exists sales_customers_tax_status_check;
alter table sales_customers add constraint sales_customers_tax_status_check check (tax_status in ('taxable', 'exempt', 'resale', 'foreign'));
alter table sales_customers drop constraint if exists sales_customers_credit_limit_check;
alter table sales_customers add constraint sales_customers_credit_limit_check check (credit_limit is null or credit_limit >= 0);

create table if not exists sales_customer_contacts (
  id          uuid primary key default gen_random_uuid(),
  customer_id uuid not null references sales_customers(id) on delete cascade,
  name        text not null,
  role        text,
  email       text,
  phone       text,
  -- The one who gets the quotes and invoices unless the document says otherwise.
  is_primary  boolean not null default false,
  notes       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists sales_customer_contacts_customer_idx on sales_customer_contacts (customer_id);
-- At most one primary contact for a customer, whoever asks and however fast.
create unique index if not exists sales_customer_contacts_one_primary on sales_customer_contacts (customer_id) where is_primary;

create table if not exists sales_customer_addresses (
  id          uuid primary key default gen_random_uuid(),
  customer_id uuid not null references sales_customers(id) on delete cascade,
  kind        text not null default 'shipping' check (kind in ('billing', 'shipping', 'other')),
  label       text,
  address     text not null,
  is_default  boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists sales_customer_addresses_customer_idx on sales_customer_addresses (customer_id);
create unique index if not exists sales_customer_addresses_one_default on sales_customer_addresses (customer_id, kind) where is_default;

create table if not exists sales_customer_notes (
  id           uuid primary key default gen_random_uuid(),
  customer_id  uuid not null references sales_customers(id) on delete cascade,
  kind         text not null default 'note' check (kind in ('note', 'call', 'visit', 'complaint')),
  body         text not null,
  -- Who wrote it, as a name that survives the person leaving.
  author_id    uuid,
  author_name  text,
  -- The day somebody should pick this up again; done_at says they did.
  follow_up_on date,
  follow_up_done_at timestamptz,
  -- The day a reminder went out for follow_up_on, so one day tells nobody twice.
  follow_up_reminded_for date,
  created_at   timestamptz not null default now()
);
create index if not exists sales_customer_notes_customer_idx on sales_customer_notes (customer_id, created_at desc);
create index if not exists sales_customer_notes_follow_idx on sales_customer_notes (follow_up_on) where follow_up_on is not null and follow_up_done_at is null;

create table if not exists sales_follow_up_deliveries (
  id uuid primary key default gen_random_uuid(),
  note_id uuid not null references sales_customer_notes(id) on delete cascade,
  customer_id uuid not null references sales_customers(id) on delete cascade,
  user_id text not null,
  -- One pass's reminders for one person go out as one message, with one retry key.
  batch uuid not null,
  reminder_day date not null,
  message text not null,
  delivered boolean not null default false,
  unique (note_id, reminder_day, user_id)
);
create index if not exists sales_follow_up_deliveries_pending on sales_follow_up_deliveries (id) where not delivered;
