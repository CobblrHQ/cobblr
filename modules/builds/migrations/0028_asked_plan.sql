-- What another record asked for when this run is made to a revision's recipe: the
-- steps it was priced at, and who it is for. The recipe itself is never touched.
alter table builds_planned add column if not exists asked_plan jsonb;
