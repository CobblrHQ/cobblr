-- The owner's own order for the print tasks planned on the floor (planned-prints.ts).
-- A task named here goes in this order ahead of the computed rank; one not named keeps the computed rank.
-- Additive only; every statement is IF NOT EXISTS, so the file can be rerun after an interruption.
CREATE TABLE IF NOT EXISTS digifab_planned_order (
  task_id    text PRIMARY KEY,
  position   integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
