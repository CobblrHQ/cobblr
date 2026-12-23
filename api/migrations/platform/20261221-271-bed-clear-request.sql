-- A start an assistant made with the owner's words, refused only because of the bed, is held as one
-- request with its own card ("<printer>: <file> is ready to print. Is the bed clear?"). It is the same
-- table as a refused start, told apart by kind, and it waits a day instead of 30 minutes. Additive.
ALTER TABLE assistant_start_requests ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'start' CHECK (kind IN ('start', 'bed'));
