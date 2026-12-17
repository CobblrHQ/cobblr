-- Every printer's camera is found when it joins the farm and watched for
-- failures, with nothing to set up (#9891). All additive.
--
-- digifab_failure_config.camera_watch_default: what a printer with no choice of
--   its own gets. NULL means this workspace never chose: it is asked once, and
--   nothing is switched on for it.
-- digifab_device_settings.camera_watch: one printer's own switch (NULL follows
--   the workspace; false is its off switch).
-- digifab_printer_cameras: what each driver reported about the printer's camera.
-- digifab_camera_feed: the one shared picture-taker per printer.
--
-- Manual recovery: every statement can be rerun after an interruption.
ALTER TABLE digifab_failure_config ADD COLUMN IF NOT EXISTS camera_watch_default boolean;
ALTER TABLE digifab_device_settings ADD COLUMN IF NOT EXISTS camera_watch boolean;

CREATE TABLE IF NOT EXISTS digifab_printer_cameras (
  connection_id text NOT NULL,
  device_id text NOT NULL,
  -- found | none | unknown
  state text NOT NULL DEFAULT 'unknown',
  -- true when the camera can only be reached from the printer's own network, through the edge bridge
  via_bridge boolean NOT NULL DEFAULT false,
  -- how the picture is taken: bambu-jpeg | bambu-rtsp | moonraker | duet | prusalink | octoprint | address | bridge
  source text,
  note text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, device_id)
);

CREATE TABLE IF NOT EXISTS digifab_camera_feed (
  connection_id text NOT NULL,
  device_id text NOT NULL,
  -- the print being watched: a Cobblr job id when Cobblr started it, else one the feed makes
  print_key text,
  -- the printer's state at the last look, so a finish is seen once
  last_state text,
  -- a loop is alive for this printer until this time (its next look plus a minute's grace)
  watch_until timestamptz,
  last_picture_at timestamptz,
  pictures integer NOT NULL DEFAULT 0,
  -- reader id -> when it was last handed a picture
  delivered jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, device_id)
);
