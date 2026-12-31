import { sql, type Kysely } from "kysely";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { salesDocument, type SalesDocument, type DocumentPayment } from "./invoice.js";
import type { SalesDB } from "./db.js";
import { documentPdf } from "./document-pdf.js";
import { orderAvailability } from "./availability.js";
import { tellOrderMoney } from "./order-money.js";
import { orderPo } from "./customer-po.js";
import { sameShortLines } from "@cobblr/platform-contract/short-count";
import { countLines, ShortCountRefusal } from "./short-count.js";
import { orderHappened } from "./history.js";
import { settlePaidAfterLines } from "./payments.js";

const day = z.string().date();
export const PrepareDocument = z.object({
  kind: z.enum(["quote", "invoice"]),
  shop_name: z.string().trim().min(1).max(200),
  deadline: day.nullable().default(null),
  tax_rate: z.number().min(0).max(100).default(0),
  logo_file_id: z.string().uuid().nullable().default(null),
  price_breaks: z.array(z.object({ qty: z.number().finite().positive(), unit_price: z.number().finite().nonnegative(), total: z.number().finite().nonnegative() })).max(12).optional(),
  /** For an invoice with fewer pieces made than ordered: bill what was made, or what was ordered. */
  short_count: z.enum(["bill_made", "bill_ordered"]).optional(),
  /** The counts the person saw when they chose, as the refusal gave them. */
  short_lines: z.array(z.object({ line_id: z.string().uuid(), made: z.number().finite(), ordered: z.number().finite() })).max(500).optional(),
}).strict();
export type PrepareDocumentInput = z.input<typeof PrepareDocument>;

export async function prepareDocument(db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string, raw: unknown, instance?: string) {
  const input = PrepareDocument.parse(raw);
  const currency = await platform().money.currency(orgId);
  // Counted before the transaction: whoever counts reads on a connection of its own.
  const issued = input.kind === "invoice" && await db.selectFrom("sales_order_documents").select("id").where("order_id", "=", orderId).where("kind", "=", "invoice").executeTakeFirst();
  const counted = input.kind === "invoice" && !issued ? await countLines(db, orgId, orderId) : null;
  const short = counted?.short ?? [];
  if (short.length && !(input.short_count && sameShortLines(short, input.short_lines))) throw new ShortCountRefusal(short);
  if (short.length && input.short_count === "bill_made" && short.length === counted!.qty.size && short.every((l) => l.made <= 0)) throw new Error("Nothing on this order has been made yet, so there is nothing to bill for what was made.");
  const result = await platform().activity.transaction(orgId, db, async (trx, log) => {
    let query = trx.selectFrom("sales_orders").selectAll().where("id", "=", orderId);
    if (instance) query = query.where("instance", "=", instance);
    const order = await query.forUpdate().executeTakeFirst();
    if (!order) throw new Error("That order is not here any more.");
    const existing = await trx.selectFrom("sales_order_documents").selectAll().where("order_id", "=", order.id).where("kind", "=", input.kind).executeTakeFirst();
    if (existing && input.kind === "invoice") return { document: existing, reused: true };
    const date = await platform().accounts.dayFor(userId);
    if (input.deadline && input.deadline < date) throw new Error("Choose a date today or later.");
    const items = await trx.selectFrom("sales_order_items").selectAll().where("order_id", "=", order.id).orderBy("created_at").orderBy("id").execute();
    if (counted && (items.length !== counted.qty.size || items.some((it) => counted.qty.get(it.id) !== Number(it.qty)))) throw new Error("The order's lines changed while its invoice was being made. Look at it again.");
    const customer = order.customer_id ? await trx.selectFrom("sales_customers").selectAll().where("id", "=", order.customer_id).where("instance", "=", order.instance).executeTakeFirst() : null;
    const availability = await orderAvailability(orgId, items.map(it => ({ ...it, qty: Number(it.qty), qty_fulfilled: Number(it.qty_fulfilled) })), []);
    let logo: SalesDocument["logo"] = existing?.snapshot.logo ?? null;
    if (input.logo_file_id) {
      const file = await platform().files.read(orgId, input.logo_file_id, "original");
      if (!file || !["image/png", "image/jpeg"].includes(file.mimeType) || file.bytes.length > 1_000_000) throw new Error("Choose a PNG or JPEG logo smaller than 1 MB from this workspace.");
      logo = { mime: file.mimeType as "image/png" | "image/jpeg", base64: Buffer.from(file.bytes).toString("base64") };
    }
    const billed = short.length && input.short_count === "bill_made"
      ? items.flatMap((it) => { const l = short.find((s) => s.line_id === it.id); return !l ? [it] : l.made > 0 ? [{ ...it, qty: String(l.made) }] : []; })
      : items;
    const { short_count, short_lines: _seen, ...asked } = input;
    const snapshot = salesDocument({ ...order, items: billed, availability }, currency, { ...asked, number: "", date, logo, customer_address: customer?.address ?? null,
      // Prepared again from the order, a quote keeps the quantities it offered, as it keeps its logo.
      price_breaks: input.kind === "quote" ? input.price_breaks ?? existing?.snapshot.price_breaks ?? null : null,
      ...(input.kind === "invoice" ? { customer_po: orderPo(order), ...(short.length && short_count ? { short_count: { choice: short_count, lines: short } } : {}) } : {}) });
    await documentPdf(snapshot);
    if (existing) snapshot.number = existing.number;
    else {
      const counter = await trx.insertInto("sales_document_counters").values({ instance: order.instance, kind: input.kind, last_number: 1 })
        .onConflict(oc => oc.columns(["instance", "kind"]).doUpdateSet({ last_number: sql` sales_document_counters.last_number + 1` })).returning("last_number").executeTakeFirstOrThrow();
      snapshot.number = `${input.kind === "invoice" ? "INV" : "Q"}-${String(counter.last_number).padStart(4, "0")}`;
    }
    const values = { order_id: order.id, instance: order.instance, kind: input.kind, number: snapshot.number, snapshot: JSON.stringify(snapshot) };
    const document = await trx.insertInto("sales_order_documents").values(values)
      .onConflict(oc => oc.columns(["order_id", "kind"]).doUpdateSet({ snapshot: values.snapshot, revision: sql`gen_random_uuid()`, created_at: new Date() }))
      .returningAll().executeTakeFirstOrThrow();
    await log({ orgId, userId, action: "order_document_prepared", ref: { module: "sales", entityType: "order", entityId: orderId }, diff: { kind: input.kind, number: document.number } });
    if (input.kind === "invoice") await orderHappened(trx, orgId, orderId, { kind: "invoice", detail: { number: document.number, ...(snapshot.short_count ? { short_count: snapshot.short_count.choice, short_lines: snapshot.short_count.lines } : {}) }, by_user: userId }, [], log);
    return { document, reused: false };
  });
  // Billed for fewer, the order may already be paid in full by what was received before.
  if (!result.reused && result.document.snapshot.short_count?.choice === "bill_made") await settlePaidAfterLines(db, orgId, orderId);
  if (input.kind === "invoice" && !result.reused) await tellOrderMoney(db, orgId, orderId);
  return result;
}

export async function documentPayment(order: { paid: boolean; paid_at: Date | null }, userId: string | null): Promise<DocumentPayment> {
  return { paid: order.paid, paid_on: order.paid && order.paid_at ? await platform().accounts.dayFor(userId, { now: order.paid_at }) : null };
}
