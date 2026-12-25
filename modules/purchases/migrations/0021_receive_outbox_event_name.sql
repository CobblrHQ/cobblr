-- The outbox carries the way back as well as the way in (ARCH-02).
--
-- A receipt taken back (a shipping notice proved the order was still on its
-- way) was told to the stock wire with a plain emit after the commit: a
-- crash or a refused write between the two left the shelf holding stock the
-- order no longer claimed, and the next real arrival added it again. The take
-- back now waits in this outbox in the transaction that clears the receipt,
-- and the row says which event it delivers. Rows that exist already are
-- receipts. Additive, with a default.

alter table purchases_receive_outbox
  add column if not exists event_name text not null default 'purchases.order_item.received';
