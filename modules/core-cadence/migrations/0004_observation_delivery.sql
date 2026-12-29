-- A replay after the ledger committed but before its event acknowledgement is
-- the same observation. Null keeps manual entries independent of the bus.
alter table core_cadence_events add column delivery_id text unique;
