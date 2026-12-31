-- An issued invoice is told in the order's own history, with what was decided
-- when fewer pieces were made than it would bill.
alter table sales_order_history drop constraint if exists sales_order_history_kind_check;
alter table sales_order_history add constraint sales_order_history_kind_check
  check (kind in ('status', 'stock', 'shipped', 'email', 'work_order', 'line', 'delivered', 'return', 'payment', 'hold', 'invoice'));
