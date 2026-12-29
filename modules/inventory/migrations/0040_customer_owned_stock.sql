-- Stock that belongs to somebody else: a customer's parts, here to be worked on.
--
-- A job shop holds its customers' property beside its own. It is counted,
-- placed and labelled like any stock, but it is never ours: it adds nothing to
-- what the stock is worth and is never sold. Null owner = ours, which is every
-- row there was before this.
alter table inventory_parts add column if not exists owner_kind text;
alter table inventory_parts add column if not exists owner_id text;
-- No cost on it, ever: a figure that adds cost times quantity (the dashboard,
-- a view's total, a ledger) is then right without knowing about owners.
alter table inventory_parts add column if not exists owner_name text
  constraint inventory_parts_owned_has_no_cost check (owner_name is null or cost is null);
-- The record that brought it here (a line of a customer receipt), so taking it
-- in again after a lost reply finds it instead of making a second one.
alter table inventory_parts add column if not exists owner_ref text;

create index if not exists inventory_parts_owner_idx
  on inventory_parts (owner_kind, owner_id) where owner_name is not null;
create unique index if not exists inventory_parts_owner_ref_key
  on inventory_parts (owner_ref) where owner_ref is not null;
