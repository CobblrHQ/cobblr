-- One guided change of filament per printer. `state` is what the pure machine
-- in families/printers/filament-change.ts reads and writes; `version` lets one
-- writer win when a report, an answer and the sweep arrive together.
CREATE TABLE digifab_filament_changes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_id    text NOT NULL,
  connection_id text NOT NULL,
  serial        text NOT NULL,
  slot          text NOT NULL DEFAULT '1',
  step          text NOT NULL,
  state         jsonb NOT NULL,
  version       integer NOT NULL DEFAULT 1,
  -- When the command in `state.sending` was handed to the printer.
  sending_at    timestamptz,
  -- What the question that stands in the room was last asked as.
  asked         text,
  started_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  closed_at     timestamptz
);

CREATE UNIQUE INDEX digifab_filament_changes_one_open
  ON digifab_filament_changes (connection_id, serial) WHERE closed_at IS NULL;
CREATE INDEX digifab_filament_changes_machine
  ON digifab_filament_changes (machine_id, created_at DESC);

-- "Is it coming out?" answered by Cobblr while the printer feels filament in
-- the head. Off until the owner allows it.
ALTER TABLE digifab_device_settings
  ADD COLUMN auto_confirm_filament boolean NOT NULL DEFAULT false;
