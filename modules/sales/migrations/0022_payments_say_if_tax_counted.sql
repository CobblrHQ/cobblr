-- Before an issued invoice's tax was owed (TRUTH-12), an order was paid once its
-- payments covered its lines, and no more could be recorded. Such a payment says
-- nothing about the tax, so the order it paid stays paid (returns.ts orderMoney).
-- False is also what an api from before this writes on the same database, and what
-- a backup from before it restores: both mean the old rule. New code writes true.
alter table sales_payments add column tax_counted boolean not null default false;
