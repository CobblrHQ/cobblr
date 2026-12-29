-- Order status and its follow-ups commit as one, from every writer. This is
-- separate from sales_money_outbox, which retains its existing bookkeeping.
create or replace function sales_keep_status_events() returns trigger language plpgsql as $$
begin
  if old.status is not distinct from new.status and old.delivered_at is not distinct from new.delivered_at then return new; end if;
  if old.status is distinct from new.status then
    perform core_activity_log_keep_event('sales:' || new.id, 'sales.order.status_changed',
      jsonb_build_object('orderId', new.id, 'from', old.status, 'to', new.status));
    if new.status = 'shipped' then
      perform core_activity_log_keep_event('sales:' || new.id, 'sales.order.shipped',
        jsonb_build_object('orderId', new.id, 'carrier', new.carrier, 'trackingNumber', new.tracking_number));
    end if;
  end if;
  if old.delivered_at is null and new.delivered_at is not null then
    perform core_activity_log_keep_event('sales:' || new.id, 'sales.order.delivered',
      jsonb_build_object('orderId', new.id, 'deliveredAt', new.delivered_at));
  end if;
  return new;
end;
$$;
create trigger sales_status_events after update of status, delivered_at on sales_orders
  for each row execute function sales_keep_status_events();
