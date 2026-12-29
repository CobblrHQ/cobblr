-- What one of something costs is often less than a cent: a hook, a rivet, a
-- foot of wire. numeric(12,2) rounded it, so 40,000 hooks at 0.0325 were valued
-- at 1,200 instead of 1,300 and could never match the books they came from.
-- Every value there is already fits, and dropping the limit rewrites nothing.
-- PHASE: contract
-- SAFE WHEN: always; the column only widens, and code from before this reads and writes it as it did.
alter table inventory_parts alter column cost type numeric;
