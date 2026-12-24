-- A print-update rule that could not take its picture says so: the last reason, and when. Cleared by the next picture.
-- Additive only; IF NOT EXISTS so the file can be rerun after an interruption.
ALTER TABLE digifab_print_rules ADD COLUMN IF NOT EXISTS last_picture_error text;
ALTER TABLE digifab_print_rules ADD COLUMN IF NOT EXISTS last_picture_error_at timestamptz;
