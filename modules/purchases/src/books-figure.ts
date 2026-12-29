// What has arrived from suppliers, at the order's price, for the books to
// compare with what they took in.

import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { registerBooksFigure } from "@cobblr/platform-contract/books-figures";
import { fieldCurrency, roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { PurchasesDB } from "./db.js";

export function registerReceivedFigure(): void {
  registerBooksFigure({
    key: "received", label: "Goods received from suppliers", module: "purchases", account: "received_not_billed",
    // Bills move the same account and are the books' own, so only arrivals are compared.
    sources: ["purchases:order"], credit: true,
    read: async (orgId, since) => {
      const db = (await platform().tenants.getDb(orgId)) as Kysely<PurchasesDB>;
      const home = await platform().money.currency(orgId);
      const rows = await sql<{ id: string; name: string; amount: string; order_metadata: unknown; line_metadata: unknown; day: string }>`
        select o.id, coalesce(o.order_number, 'Order') as name, o.metadata as order_metadata, i.metadata as line_metadata,
          coalesce(i.received_at, i.updated_at)::date::text as day,
          (
            coalesce(i.line_amount / nullif(i.qty, 0), i.unit_cost) * greatest(
              case when i.received_at is not null then i.qty else coalesce(i.received_qty, 0) end
              - coalesce((select sum(r.qty) from purchases_returns r where r.line_id = i.id and r.stock_returned_at is not null and not r.moved_in and r.stage <> 'cancelled'), 0), 0)
          )::text as amount
        from purchases_order_items i join purchases_orders o on o.id = i.order_id
        where coalesce(i.received_at, i.updated_at) >= ${since}::date and (i.received_at is not null or i.received_qty > 0)
          and coalesce(i.line_amount, i.unit_cost) is not null`.execute(db);
      const orders = new Map<string, { id: string; name: string; amount: number; currency: string }>();
      for (const r of rows.rows) {
        const currency = fieldCurrency(r.line_metadata, "unit_cost", fieldCurrency(r.order_metadata, "total_cost", home));
        const amount = roundMoneyAmount(Number(r.amount), currency);
        const converted = await platform().money.total(orgId, [{ value: { amount, currency }, day: r.day }], home);
        if (Object.keys(converted.excluded).length) throw new Error(`No receipt exchange rate for ${currency} on ${r.day}`);
        const order = orders.get(r.id) ?? { id: r.id, name: r.name, amount: 0, currency: home };
        order.amount = roundMoneyAmount(order.amount + converted.amount, home);
        orders.set(r.id, order);
      }
      return [...orders.values()];
    },
  });
}
