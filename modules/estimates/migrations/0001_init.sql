-- estimates: work centres with their rates, estimates priced from setup and run
-- time at several quantities, and the jobs those estimates become.
--
-- manual recovery if this fails partway:
--   DROP TABLE IF EXISTS estimates_jobs, estimates_estimates, estimates_work_centres, estimates_counters;
--   DELETE FROM _prisma_migrations WHERE migration_name = '0001_init';

create table estimates_counters (
  kind        text primary key,
  last_number integer not null default 0
);

create table estimates_work_centres (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  description     text,
  -- How it is timed: by the piece, or by the load (an oven or a rack that takes many at once).
  basis           text not null default 'piece' check (basis in ('piece', 'load')),
  -- Per hour, in the workspace's currency.
  labour_rate     numeric not null default 0 check (labour_rate >= 0),
  machine_rate    numeric not null default 0 check (machine_rate >= 0),
  -- Null: setting up costs the labour rate.
  setup_rate      numeric check (setup_rate >= 0),
  pieces_per_load numeric check (pieces_per_load > 0),
  load_minutes    numeric check (load_minutes >= 0),
  -- How many of it there are (two booths), and the hours each runs in a day: its capacity.
  stations        integer not null default 1 check (stations > 0),
  hours_per_day   numeric check (hours_per_day > 0 and hours_per_day <= 24),
  active          boolean not null default true,
  notes           text,
  metadata        jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create table estimates_estimates (
  id              uuid primary key default gen_random_uuid(),
  number          text not null,
  version         integer not null default 1,
  -- The first version's id: every version of one estimate shares it.
  family_id       uuid not null,
  superseded_by   uuid references estimates_estimates(id) on delete set null,
  status          text not null default 'draft' check (status in ('draft', 'quoted', 'accepted', 'declined')),
  -- Weak references into other modules, never foreign keys.
  customer_id     text,
  customer_name   text,
  customer_email  text,
  part_id         text,
  part_name       text not null,
  part_number     text,
  -- The customer sends the parts and is charged for the work on them.
  customer_part   boolean not null default false,
  description     text,
  quantities      jsonb not null default '[]'::jsonb,
  operations      jsonb not null default '[]'::jsonb,
  materials       jsonb not null default '[]'::jsonb,
  services        jsonb not null default '[]'::jsonb,
  charges         jsonb not null default '[]'::jsonb,
  scrap_pct       numeric not null default 0 check (scrap_pct >= 0 and scrap_pct < 100),
  markup_mode     text not null default 'markup' check (markup_mode in ('markup', 'margin')),
  markup_pct      numeric not null default 0 check (markup_pct >= 0),
  minimum_charge  numeric not null default 0 check (minimum_charge >= 0),
  currency        text not null,
  valid_until     date,
  -- The prices as quoted; null while it is a draft, which prices from the live rates.
  priced          jsonb,
  order_id        text,
  order_line_id   text,
  quoted_qty      numeric,
  accepted_qty    numeric,
  customer_po     text,
  copied_from     jsonb,
  notes           text,
  metadata        jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (markup_mode <> 'margin' or markup_pct < 100)
);
create unique index estimates_estimates_version_idx on estimates_estimates (family_id, version);
create index estimates_estimates_order_idx on estimates_estimates (order_id);
create index estimates_estimates_created_idx on estimates_estimates (created_at desc);

create table estimates_jobs (
  id              uuid primary key default gen_random_uuid(),
  number          text not null unique,
  status          text not null default 'open' check (status in ('open', 'closed', 'cancelled')),
  estimate_id     uuid references estimates_estimates(id) on delete restrict,
  order_id        text,
  order_line_id   text,
  customer_id     text,
  customer_name   text,
  customer_po     text,
  part_id         text,
  part_name       text not null,
  part_number     text,
  customer_part   boolean not null default false,
  qty             numeric not null check (qty > 0),
  due_date        date,
  currency        text not null,
  -- The estimate's times, materials and rates as they were when the job was made.
  plan            jsonb not null default '{}'::jsonb,
  -- The run underneath, in Builds.
  build_id        text,
  planned_id      text,
  -- Estimated against actual, kept when the job closes.
  comparison      jsonb,
  closed_at       timestamptz,
  notes           text,
  metadata        jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index estimates_jobs_line_idx on estimates_jobs (order_line_id) where order_line_id is not null and status <> 'cancelled';
create index estimates_jobs_estimate_idx on estimates_jobs (estimate_id);
create index estimates_jobs_status_idx on estimates_jobs (status, due_date);

-- Names sort the way people count and read (#9713): numbers by their value
-- (M2, M8, M10), accented letters among their own (É with E), case ignored.
-- The list queries order through cobblr_natural (byName, orderKey and
-- nameAfter in @cobblr/platform-contract/name-order). It is ICU's root
-- collation with numeric ordering; a cluster built without ICU gets one that
-- sorts as before, by byte, so the queries that name it always run. Every
-- module that sorts by name creates it the same way if it is not there yet,
-- and two doing it at once leave one.
do $$
begin
  if not exists (select 1 from pg_collation where collname = 'cobblr_natural' and collnamespace = 'public'::regnamespace) then
    begin
      create collation public.cobblr_natural (provider = icu, locale = 'und-u-kn-true');
    exception
      when duplicate_object then null;
      when others then
        begin
          create collation public.cobblr_natural from "C";
        exception when duplicate_object then null;
        end;
    end;
  end if;
end $$;
