-- Previously untimed outboxes may now carry their original change time.
-- Saved receipts retain their recipients; older producer changes do not acquire new ones.
update wire_delivery_epoch set starts_at = now() where singleton;
