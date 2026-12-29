alter table core_record_access_rules
  add column subject_instance text,
  add column subject_table_prefix text;
alter table core_record_access_rules add constraint list_subject_complete
  check ((subject_instance is null) = (subject_table_prefix is null));
create unique index core_record_access_list_subject on core_record_access_rules (subject_instance)
  where subject_instance is not null;

create table core_record_access_deleted_lists (
  record_id text primary key,
  list_id text not null
);
create index core_record_access_deleted_lists_list on core_record_access_deleted_lists (list_id);
