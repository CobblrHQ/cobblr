-- Every print that ends on a linked printer draws once from the spools loaded on it.
--
-- One row per (connection, printer, print): the print's own key (the printer's
-- task or subtask id, else its start time) is what makes the draw happen once
-- however many reports, restarts or pumps see the print end. The row is claimed
-- first and settled after: `pending` waits for grams (a cloud history entry may
-- land a little after the print ends), `drawn` took them off spools, `skipped`
-- was a Cobblr job's own draw, `unknown` is a print whose grams never turned up.
--
-- Additive (lint:migration-additive): a new table, nothing the deployed api
-- reads is touched.
--
-- manual recovery if this fails partway: every statement is idempotent, rerun it.
--   DROP TABLE IF EXISTS digifab_print_draws;

CREATE TABLE IF NOT EXISTS digifab_print_draws (
  connection_id text NOT NULL,
  serial text NOT NULL,
  print_key text NOT NULL,
  -- the state the print ended in: completed | failed (a cancel reads as failed)
  outcome text NOT NULL,
  -- 0..1: 1 for a completed print, layer_num / total_layer_num for one that stopped
  share numeric NOT NULL DEFAULT 1,
  file_ref text,
  started_at timestamptz,
  ended_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending',
  note text,
  -- what was taken off which spool: [{ part_id, grams, slot, kind }]
  drawn jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, serial, print_key)
);

CREATE INDEX IF NOT EXISTS digifab_print_draws_pending ON digifab_print_draws (status) WHERE status = 'pending';
