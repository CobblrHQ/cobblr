-- Existing workspaces retain payment replies and the sealed instructions of an ACH run.
-- manual recovery if this fails partway: rerun; both changes are additive and idempotent.
create table if not exists accounting_payment_requests (
  id uuid primary key,
  input text not null,
  result text not null
);
alter table accounting_payment_runs add column if not exists ach_sealed text;
