-- accounting: what the shop's jobs have cost, told by the module that runs them.
-- The books are brought to the whole cost of a job each time (src/job-costs.ts).
--
-- manual recovery if this fails partway:
--   drop table if exists accounting_jobs;
--   delete from accounting_accounts where role in ('applied', 'scrap') and not exists (select 1 from accounting_lines l where l.account_id = accounting_accounts.id);

-- Wages and rent are booked when they are paid. What a job took of them is
-- credited to 'applied', so one hour is never an expense twice.
insert into accounting_accounts (number, name, type, role) values
  ((select case when exists (select 1 from accounting_accounts where number = '5800') then '5800-SC' else '5800' end), 'Scrap and spoiled work', 'expense', 'scrap'),
  ((select case when exists (select 1 from accounting_accounts where number = '5900') then '5900-AP' else '5900' end), 'Labor and overhead charged to jobs', 'expense', 'applied');

create table accounting_jobs (
  -- The job, in the module that has it (weak, never a foreign key).
  id         uuid primary key,
  number     text not null default '',
  customer   text,
  status     text not null check (status in ('open', 'closed', 'cancelled')),
  -- The last state heard: an older one that arrives late changes nothing.
  rev        bigint not null,
  updated_at timestamptz not null default now()
);
