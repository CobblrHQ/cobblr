// Confirm order (sales:confirm-order): the handler its manifest entry names. Wired in ./index.ts.
// The same move as picking "confirmed" on a draft order: the customer accepted what was quoted.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import type { SalesDB } from "../db.js";
import { orderHappened } from "../history.js";

export function registerConfirmOrderAction(): void {
  platform().actions.registerHandler("sales.confirm-order", async (ctx) => {
    const order = requireActionEntity(ctx);
    const po = typeof ctx.args?.customer_po === "string" ? ctx.args.customer_po.trim().slice(0, 200) : "";
    const due = typeof ctx.args?.due_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ctx.args.due_date.trim()) ? ctx.args.due_date.trim() : "";
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<SalesDB>;
    const afterCommit: Array<() => Promise<void>> = [];
    const result = await platform().activity.transaction(ctx.orgId, db, async (trx, log) => {
      const now = await trx.selectFrom("sales_orders").select(["id", "status", "order_number"]).where("id", "=", order.id).forUpdate().executeTakeFirst();
      if (!now) return { ok: false as const, error: "That order is not here any more." };
      if (now.status === "cancelled") return { ok: false as const, error: "That order was cancelled. Reinstate it first." };
      if (now.status !== "draft") return { ok: false as const, skipped: true as const, deliverySatisfied: true as const, error: `That order is already ${now.status}.` };
      await trx.updateTable("sales_orders")
        .set({ status: "confirmed", updated_at: new Date(), ...(due ? { due_date: due } : {}), ...(po ? { metadata: sql`metadata || ${JSON.stringify({ customer_po: po })}::jsonb` } : {}) } as never)
        .where("id", "=", now.id).execute();
      await orderHappened(trx, ctx.orgId, now.id, { kind: "status", from_status: "draft", to_status: "confirmed", by_user: ctx.userId }, afterCommit, log, db);
      return { ok: true as const, orderId: now.id, summary: `Order ${now.order_number ?? ""} confirmed.`.replace("  ", " ") };
    });
    for (const publish of afterCommit) await publish();
    return result;
  });
}
