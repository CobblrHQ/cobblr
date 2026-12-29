// What customers owe on invoiced orders, as the orders themselves say it.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { registerBooksFigure } from "@cobblr/platform-contract/books-figures";
import type { SalesDB } from "./db.js";
import { moneyOfOrders } from "./returns.js";

export async function openOrderMoney(db: Kysely<SalesDB>, home: string, since: string) {
  const orders = await db.selectFrom("sales_orders as o").innerJoin("sales_order_documents as d", "d.order_id", "o.id")
    .select(["o.id", "o.order_number", "o.customer_name", "o.status", "o.paid", "o.metadata", "d.snapshot"]).where("d.kind", "=", "invoice").execute();
  const counted = orders.filter((o) => o.snapshot.date >= since);
  const money = await moneyOfOrders(db, counted, home);
  return counted.map((o) => {
    const m = money.get(o.id)!;
    return { id: o.id, name: `${o.order_number ?? "Order"}${o.customer_name ? `, ${o.customer_name}` : ""}`, amount: m.owed - m.refund_due, currency: m.currency };
  });
}

export function registerCustomersFigure(): void {
  registerBooksFigure({
    key: "customers_owe", label: "What customers owe on invoiced orders", module: "sales", account: "receivable",
    openItems: true,
    read: async (orgId, since) => openOrderMoney((await platform().tenants.getDb(orgId)) as Kysely<SalesDB>, await platform().money.currency(orgId), since),
  });
}
