import { sql, type Kysely } from "kysely";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import type { SalesDB } from "./db.js";
import { nextOrderNumber, refuseTakenOrderNumber } from "./order-number.js";
import { addLine, MOST_A_LINE_COSTS, MOST_ON_A_LINE } from "./order-lines.js";
import { isSaleDay } from "./sale-day.js";
import { creditWarningFor } from "./customer-relationship.js";
import { orderHappened } from "./history.js";
import { webLink } from "@cobblr/platform-contract/web-link";
import { findCustomer, whichCustomer } from "./customer-match.js";

const text = z.string().trim().min(1).max(2000);
export const CreateOrder = z.object({
  instance: z.string().trim().min(1).max(200).default("sales"),
  order_number: text.optional(),
  status: z.enum(["draft", "confirmed"]).default("confirmed"),
  order_date: z.string().refine(isSaleDay, "That is not a day a sale can be on.").optional(),
  due_date: z.string().refine(isSaleDay, "That is not a day a sale can be on.").optional(),
  shipping_address: z.string().max(4000).optional(),
  notes: z.string().max(10000).optional(),
  metadata: z.record(z.unknown()).optional(),
  source: z.object({ name: text, ref: text, url: webLink().max(4000).refine((v) => /^https?:\/\//.test(v)).optional() }).optional(),
  customer: z.object({ id: z.string().uuid().optional(), name: text.optional(), email: z.string().trim().toLowerCase().email().optional(), phone: z.string().max(200).optional(), address: z.string().max(4000).optional(),
    /** Said outright: a customer of their own, whoever else has the name. */
    new: z.boolean().optional(),
    /** A person here typed the name, though the order carries a source: an estimate's quote, not a store's buyer. */
    typed: z.boolean().optional() }).optional(),
  items: z.array(z.object({ part_id: z.string().uuid().nullable().optional(), description: z.string().max(2000).nullable().optional(), qty: z.number().finite().positive().max(MOST_ON_A_LINE), unit_price: z.number().finite().nonnegative().max(MOST_A_LINE_COSTS).nullable().optional(), metadata: z.record(z.unknown()).optional() })).min(1).max(200),
});
export type CreateOrderInput = z.infer<typeof CreateOrder>;

export async function createOrder(db: Kysely<SalesDB>, orgId: string, userId: string | null, raw: unknown) {
  const parsed = CreateOrder.safeParse(raw);
  if (!parsed.success) return { ok: false as const, error: `Cannot create order: ${parsed.error.issues.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ")}` };
  const a = parsed.data;
  const orderDay = a.order_date ?? await platform().accounts.dayFor(userId);
  const afterCommit: Array<() => Promise<void>> = [];
  const result = await platform().activity.transaction(orgId, db, async (trx, log) => {
    // Serialize creates in an instance, including customer reuse and generated numbers.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`sales:create:${a.instance}`}, 0))`.execute(trx);
    if (a.source) {
      const old = await trx.selectFrom("sales_orders").select(["id", "customer_id", "order_number"]).where("instance", "=", a.instance)
        .where("source_name", "=", a.source.name).where("source_ref", "=", a.source.ref).executeTakeFirst();
      if (old) {
        const lines = await trx.selectFrom("sales_order_items").select("id").where("order_id", "=", old.id).orderBy("created_at").orderBy("id").execute();
        return { ok: true as const, orderId: old.id, orderNumber: old.order_number, customerId: old.customer_id, lineIds: lines.map((l) => l.id), duplicate: true };
      }
    }
    let customerId: string | null = null;
    let customerName = a.customer?.name ?? null;
    const known = await findCustomer(trx, a.instance, a.customer, !a.source || a.customer?.typed === true);
    if ("gone" in known) return { ok: false as const, error: "That customer is not in Sales any more. Choose one that is." };
    if ("ask" in known) return { ok: false as const, error: "", ask: known.ask };
    if (known.found) { customerId = known.found.id; customerName = known.found.name; }
    if (!customerId && a.customer && (a.customer.name || a.customer.email)) {
      const c = await trx.insertInto("sales_customers").values({ instance: a.instance, name: a.customer.name || a.customer.email!, email: a.customer.email ?? null, phone: a.customer.phone ?? null, address: a.customer.address ?? null, notes: null, metadata: {} }).returningAll().executeTakeFirstOrThrow();
      customerId = c.id; customerName = c.name;
      await log({ orgId, userId, action: "customer_created", ref: { module: "sales", entityType: "customer", entityId: c.id }, diff: { name: c.name } });
      afterCommit.push(async () => {
        // event-loss-ok: Order state, stock and money have their own saved receipts; this optional record notice is not fulfilment, shipping or payment itself.
        await platform().events.emit("sales.customer.created", { orgId, customerId: c.id, userId });
      });
    }
    // A store's own reference may match another store's, and its source already
    // tells them apart: refusing it would lose an order somebody has paid for.
    if (a.order_number && !a.source) await refuseTakenOrderNumber(trx, a.instance, a.order_number);
    const order = await trx.insertInto("sales_orders").values({
      instance: a.instance, customer_id: customerId, customer_name: customerName,
      order_number: a.order_number || await nextOrderNumber(trx, a.instance), status: a.status, order_date: orderDay, due_date: a.due_date ?? null,
      shipping_address: a.shipping_address ?? null, notes: a.notes ?? null, metadata: a.metadata ?? {},
      source_name: a.source?.name ?? null, source_ref: a.source?.ref ?? null, source_url: a.source?.url ?? null,
    } as never).returningAll().executeTakeFirstOrThrow();
    await orderHappened(trx, orgId, order.id, { kind: "status", to_status: order.status, by_user: userId }, afterCommit, log);
    const lineIds: string[] = [];
    for (const line of a.items) lineIds.push((await addLine(trx, orgId, userId, order.id, line, afterCommit, log)).id);
    await log({ orgId, userId, action: "order_created", ref: { module: "sales", entityType: "order", entityId: order.id }, diff: { name: customerName ?? order.order_number, source: a.source ?? null } });
    afterCommit.push(async () => {
      // event-loss-ok: Order state, stock and money have their own saved receipts; this optional record notice is not fulfilment, shipping or payment itself.
      await platform().events.emit("sales.order.created", { orgId, orderId: order.id });
    });
    return { ok: true as const, orderId: order.id, orderNumber: order.order_number, customerId, lineIds, duplicate: false };
  });
  if (!result.ok && "ask" in result && result.ask) return { ...(await whichCustomer(db, result.ask)), credit_warning: null as string | null };
  for (const publish of afterCommit) await publish();
  if (result.ok && a.status === "confirmed" && !result.duplicate) {
    const credit_warning = await creditWarningFor(db, result.customerId, await platform().money.currency(orgId));
    return { ...result, credit_warning };
  }
  return { ...result, credit_warning: null as string | null };
}
