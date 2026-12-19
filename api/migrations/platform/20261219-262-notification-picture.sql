-- A notification can carry a picture of what it is about (an automation's
-- message about a record with a photo): the stored file's id and a short
-- description for it. Additive: one nullable column, nothing reads it unset.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS picture jsonb;
