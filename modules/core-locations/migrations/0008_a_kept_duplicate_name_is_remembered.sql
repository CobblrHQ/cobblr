-- One place holds one of a name (siblings.ts), unless a person keeps a second
-- on purpose (allow_duplicate, the "Keep this name anyway" button). That choice
-- was not stored, so nothing below the routes could tell a kept duplicate from
-- one a race or an old build made, and the rule could not become the
-- database's own (#4115). duplicate_ok is the choice, on the row: set by the
-- allow_duplicate doors and an Undo's, and by the boot heal for every
-- duplicate already there (heal-duplicate-names.ts), so nobody's names are
-- changed. A later release adds a unique index on (parent, name) for the rows
-- where it is false.
alter table core_locations_locations add column if not exists duplicate_ok boolean not null default false;
