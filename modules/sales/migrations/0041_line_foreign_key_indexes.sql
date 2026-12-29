-- Deleting an order line looks for the draws, returns and holds that name it by
-- line_id; none had an index on it, so each delete read the whole table
-- (DATA-26). Indexes only.
CREATE INDEX IF NOT EXISTS sales_stock_draws_line_idx ON sales_stock_draws (line_id);
CREATE INDEX IF NOT EXISTS sales_returns_line_idx ON sales_returns (line_id);
CREATE INDEX IF NOT EXISTS sales_holds_line_idx ON sales_holds (line_id);
