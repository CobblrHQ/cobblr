-- PHASE: contract
-- SAFE WHEN: nothing reads inventory_parts.search_blob: the column is named only in the derived-column
--            lists (sync-writer.ts, backup, import), which skip it, and in comments. It is dropped, and
--            the table that replaces it is read only inside a search's WHERE.
--
-- Search by part reads an index again (PERF-02). The trigram index of 0005 was built over
-- lower(five columns) and nothing queried it: search became a folded LIKE over eight columns and the
-- whole metadata, evaluated on every row, so a workspace of 40,000 parts normalised and regex-replaced
-- every row for each search, up to twice per global search. inventory_parts_searchtext keeps one folded
-- text per part (lower, NFKD, combining marks gone, the letters a keyboard spells out; the eight columns
-- the search reads and the metadata's values, followed by the same with its spaces and hyphens taken
-- out, the way a long word typed joined finds "Screw driver"), under a trigram index.
--
-- Its own table and not a column of the part, on purpose: a column is part of the row, so every
-- select-all, export and event would carry it, hidden fields included. Secret values are left out of
-- the text altogether. Nothing selects the text: a search asks which parts hold the typed words and
-- then matches them exactly, skipping the fields the reader may not read. Stored and not computed, so
-- a broad search does not fold every row again. The trigger runs ALWAYS, so a restore, which turns
-- ordinary triggers off, keeps it too; a backup never carries the table (backup.ts). The fold must
-- agree with foldedSql in packages/platform-contract/src/text-search.ts; a test holds the two.
--
-- Each migration is transactional: retrying after a failure keeps completed phases and reruns only the failed one.
create extension if not exists pg_trgm;

drop index if exists inventory_parts_search_trgm_idx;
alter table inventory_parts drop column if exists search_blob;

create or replace function inventory_part_search_text(
  name text, description text, manufacturer text, notes text, serial_number text, model_number text, state text, unit text, metadata jsonb
) returns text language sql immutable parallel safe as $fn$
  select
    replace(replace(replace(replace(translate(regexp_replace(pg_catalog.normalize(lower(coalesce(name, '') || ' ' || coalesce(description, '') || ' ' || coalesce(manufacturer, '') || ' ' || coalesce(notes, '') || ' ' || coalesce(serial_number, '') || ' ' || coalesce(model_number, '') || ' ' || coalesce(state, '') || ' ' || coalesce(unit, '') || ' ' ||
      coalesce(jsonb_path_query_array(metadata, '$.* ? (!exists(@.__cobblr_secret))')::text, '')), 'NFKD'), '[\u0300-\u036f]', '', 'g'), 'øłđðı', 'olddi'), 'ß', 'ss'), 'æ', 'ae'), 'œ', 'oe'), 'þ', 'th') || ' ' ||
    translate(replace(replace(replace(replace(translate(regexp_replace(pg_catalog.normalize(lower(coalesce(name, '') || ' ' || coalesce(description, '') || ' ' || coalesce(manufacturer, '') || ' ' || coalesce(notes, '') || ' ' || coalesce(serial_number, '') || ' ' || coalesce(model_number, '') || ' ' || coalesce(state, '') || ' ' || coalesce(unit, '') || ' ' ||
      coalesce(jsonb_path_query_array(metadata, '$.* ? (!exists(@.__cobblr_secret))')::text, '')), 'NFKD'), '[\u0300-\u036f]', '', 'g'), 'øłđðı', 'olddi'), 'ß', 'ss'), 'æ', 'ae'), 'œ', 'oe'), 'þ', 'th'), ' -', '')
$fn$;

create table if not exists inventory_parts_searchtext (
  part_id uuid primary key,
  body    text not null
);

create or replace function inventory_parts_searchtext_keep() returns trigger language plpgsql as $keep$
begin
  if tg_op = 'TRUNCATE' then
    delete from inventory_parts_searchtext;
    return null;
  end if;
  if tg_op = 'DELETE' or (tg_op = 'UPDATE' and old.id is distinct from new.id) then
    delete from inventory_parts_searchtext where part_id = old.id;
    if tg_op = 'DELETE' then return null; end if;
  end if;
  insert into inventory_parts_searchtext (part_id, body)
    values (new.id, inventory_part_search_text(new.name, new.description, new.manufacturer, new.notes, new.serial_number, new.model_number, new.state, new.unit, new.metadata))
    on conflict (part_id) do update set body = excluded.body
    where inventory_parts_searchtext.body is distinct from excluded.body;
  return null;
end
$keep$;

drop trigger if exists inventory_parts_searchtext_keep on inventory_parts;
create trigger inventory_parts_searchtext_keep
  after insert or update or delete on inventory_parts for each row execute function inventory_parts_searchtext_keep();
alter table inventory_parts enable always trigger inventory_parts_searchtext_keep;
drop trigger if exists inventory_parts_searchtext_clear on inventory_parts;
create trigger inventory_parts_searchtext_clear
  after truncate on inventory_parts for each statement execute function inventory_parts_searchtext_keep();
alter table inventory_parts enable always trigger inventory_parts_searchtext_clear;
