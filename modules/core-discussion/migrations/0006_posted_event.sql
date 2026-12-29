-- A posted message and its share/automation follow-up are one tenant write.
create or replace function core_discussion_keep_posted() returns trigger language plpgsql as $$
declare source core_discussion_conversations%rowtype;
begin
  select * into source from core_discussion_conversations where id = new.conversation_id;
  if new.deleted_at is not null then
    update platform_local set value = coalesce((select jsonb_agg(e order by position) from jsonb_array_elements(value) with ordinality q(e, position)
      where e->'payload'->>'comment_id' is distinct from new.id::text), '[]'::jsonb)
      where key = 'producer-events:discussion:' || new.conversation_id;
    return new;
  end if;
  if new.status <> 'posted' then return new; end if;
  if tg_op = 'UPDATE' and old.status = 'posted' then return new; end if;
  perform core_activity_log_keep_event('discussion:' || new.conversation_id, 'core-discussion.comment.posted',
    jsonb_build_object('conversation_id', new.conversation_id, 'comment_id', new.id,
      'source_module', source.source_module, 'source_type', source.source_type, 'source_id', source.source_id,
      'author_user_id', new.author_user_id, 'author_kind', new.author_kind, 'author_name', new.author_name, 'body', new.body));
  return new;
end;
$$;
create trigger core_discussion_posted_event after insert or update of status, deleted_at on core_discussion_comments
  for each row execute function core_discussion_keep_posted();
