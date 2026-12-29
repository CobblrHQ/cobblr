-- Keep the ask intact and retain what inventory actually moved, including zero.
-- Older completed receipts keep their recorded quantity when the amount is unknown.
-- manual recovery if this fails partway: rerun; the column is additive.
alter table sales_stock_draws add column if not exists moved_qty numeric check (moved_qty >= 0);
