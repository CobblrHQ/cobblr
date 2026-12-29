-- A row trigger can retain an event without a second connection or a secret.
-- Only upgraded connections opt in; older servers own their ordinary emit.
-- The prefixed workspace binding survives restore's bare-id remapping.
create or replace function core_activity_log_keep_event(record_key text, event_name text, payload jsonb)
returns void language plpgsql as $$
declare item jsonb; origin text := nullif(current_setting('cobblr.producer_org', true), '');
begin
  if origin is null then return; end if;
  item := jsonb_build_object('id', gen_random_uuid(), 'name', event_name,
    'payload', payload || jsonb_build_object('orgId', origin), 'occurredAt', now(), 'completed', '[]'::jsonb,
    'chainId', null, 'rule', null, 'sourceWorkspace', 'workspace:' || origin);
  insert into platform_local(key, value) values ('producer-events:' || record_key, jsonb_build_array(item))
    on conflict (key) do update set value = platform_local.value || excluded.value, updated_at = now();
end;
$$;
