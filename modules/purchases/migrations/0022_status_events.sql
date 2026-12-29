-- Status and arrival follow-ups are retained even when the status writer
-- stops before it reaches its explicit postcommit notification.
create or replace function purchases_keep_status_events() returns trigger language plpgsql as $$
begin
  if old.status is not distinct from new.status then return new; end if;
  perform core_activity_log_keep_event('purchases:' || new.id, 'purchases.order.status_changed',
    jsonb_build_object('orderId', new.id, 'from', old.status, 'to', new.status));
  if new.status = 'arrived' then
    perform core_activity_log_keep_event('purchases:' || new.id, 'purchases.order.arrived', jsonb_build_object('orderId', new.id));
  end if;
  return new;
end;
$$;
create trigger purchases_status_events after update of status on purchases_orders
  for each row execute function purchases_keep_status_events();
