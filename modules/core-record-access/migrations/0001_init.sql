-- core-record-access: who may open one record, the sensitivity labels a
-- workspace defines, and the log of what left on paper or in a file.
--
-- `audience` holds principals: r:<role>, c:<custom role id>, u:<user id>.
-- The kernel reads these tables from the row policies it puts on every table
-- that holds or names a record (api/src/platform/record-access-sql.ts).

create table core_record_access_labels (
  id            uuid primary key default gen_random_uuid(),
  name          text not null,
  banner        text not null,
  handling      text,
  color         text not null default '#b45309',
  -- null: everyone who belongs to the workspace.
  audience      text[],
  allow_public  boolean not null default false,
  allow_ai      boolean not null default false,
  position      integer not null default 0,
  created_by    uuid,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create unique index core_record_access_labels_name_idx on core_record_access_labels (lower(name));

create table core_record_access_rules (
  record_id    text primary key,
  record_kind  text not null,
  audience     text[] not null,
  note         text,
  set_by       uuid,
  set_at       timestamptz not null default now()
);

create table core_record_access_marks (
  record_id    text not null,
  record_kind  text not null,
  label_id     uuid not null references core_record_access_labels(id) on delete restrict,
  marked_by    uuid,
  marked_at    timestamptz not null default now(),
  primary key (record_id, label_id)
);
create index core_record_access_marks_label_idx on core_record_access_marks (label_id);

create table core_record_access_exports (
  id            uuid primary key default gen_random_uuid(),
  record_id     text not null,
  record_kind   text not null,
  record_title  text not null,
  label_names   text[] not null,
  user_id       uuid,
  user_name     text,
  how           text not null,
  detail        text,
  at            timestamptz not null default now()
);
create index core_record_access_exports_at_idx on core_record_access_exports (at desc);
create index core_record_access_exports_record_idx on core_record_access_exports (record_id, at desc);

-- The label list sorts names the way people count (#9713).
do $$
begin
  if not exists (select 1 from pg_collation where collname = 'cobblr_natural' and collnamespace = 'public'::regnamespace) then
    begin
      create collation public.cobblr_natural (provider = icu, locale = 'und-u-kn-true');
    exception
      when duplicate_object then null;
      when others then
        begin
          create collation public.cobblr_natural from "C";
        exception when duplicate_object then null;
        end;
    end;
  end if;
end $$;
