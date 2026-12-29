-- A person can identify the original line on an invoice without line ids.
-- Recovery: restore invoice_line_index with sales_returns from the workspace backup.
alter table sales_returns add column if not exists invoice_line_index integer check (invoice_line_index >= 0);
