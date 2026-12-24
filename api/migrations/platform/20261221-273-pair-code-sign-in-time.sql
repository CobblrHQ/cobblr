-- A phone signed in by a pair code is signed in as recently as the person who
-- made the code, not as of the scan. Null for a code made for somebody else.
ALTER TABLE auth_pair_codes ADD COLUMN signed_in_at TIMESTAMPTZ;
