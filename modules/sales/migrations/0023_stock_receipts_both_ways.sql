-- The saved stock receipt works both ways (#9990, TRUTH-17).
--
-- Selling saved a receipt before asking inventory for the parts, so a restart
-- between the draw and the line's update was finished by the next press and
-- took nothing twice. Cancelling, un-cancelling and returning went the other
-- way with a plain adjust and no receipt: a restart after the 5 went back on
-- the shelf left the line saying 5 were out, and the next Cancel put 5 more
-- back. Those now save a receipt of their own kind first, under the same table
-- and the same recovery. `qty` stays the amount, always positive; `kind` says
-- which way it goes and which line field it settles, `ask` holds what a return
-- needs to finish itself. Additive, with defaults.

alter table sales_stock_draws
  add column if not exists kind text not null default 'draw',
  add column if not exists ask jsonb not null default '{}'::jsonb;
