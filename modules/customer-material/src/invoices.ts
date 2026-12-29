// Billing the work, never the parts. The invoice is a sales order whose lines
// are the service done, made and numbered by Sales through its own actions.

import { platform, type ActivityLogParams } from "@cobblr/platform-contract";
import { z } from "zod";
import type { Db } from "./db.js";
import { countsOf, q4 } from "./counts.js";
import { refOf, withReceipt, type Trx } from "./receipts.js";
import { Refused } from "./refused.js";
import { moduleIsOn } from "./stock.js";

export const InvoiceInput = z.object({
  shop_name: z.string().trim().min(1).max(200).optional(),
  tax_rate: z.coerce.number().min(0).max(100).default(0),
  deadline: z.string().date().nullable().default(null),
});

/** The one customer in Sales with this name, so a second invoice for a typed
 *  name lands on the same customer. Two of that name is not ours to guess. */
async function customerNamed(orgId: string, name: string): Promise<string | null> {
  const found = await platform().entities.list(orgId, "sales:customer", { q: name, limit: 50 });
  const same = found.items.filter((e) => e.title.trim().toLowerCase() === name.trim().toLowerCase());
  return same.length === 1 ? same[0]!.id : null;
}

export async function invoiceService(db: Db, orgId: string, userId: string | null, receiptId: string, input: z.output<typeof InvoiceInput>): Promise<{ order_id: string; invoice: unknown }> {
  if (!(await moduleIsOn(orgId, "sales:order"))) throw new Refused("no_sales", "Turn on Sales to invoice the work: it numbers the invoice and keeps what is owed.");
  return withReceipt(db, orgId, userId, receiptId, async () => {
    const receipt = await db.selectFrom("customer_material_receipts").selectAll().where("id", "=", receiptId).executeTakeFirst();
    if (!receipt) throw new Refused("not_found", "That receipt is not here any more.", 404);
    // An earlier press whose answer was lost is finished, not billed again.
    const open = await db.selectFrom("customer_material_invoices").selectAll().where("receipt_id", "=", receiptId).where("sales_order_id", "is", null).orderBy("created_at").executeTakeFirst();
    const bill = open ?? await platform().activity.transaction(orgId, db, async (trx: Trx, log: (p: ActivityLogParams) => Promise<void>) => {
      const lines = await trx.selectFrom("customer_material_lines").selectAll().where("receipt_id", "=", receiptId).orderBy("position").forUpdate().execute();
      const due = lines.map((l) => ({ l, qty: countsOf(l).to_invoice })).filter((x) => x.qty > 0);
      if (!due.length) throw new Refused("nothing_to_invoice", "Everything processed so far is already invoiced.");
      const unpriced = due.find((x) => x.l.unit_price === null);
      if (unpriced) throw new Refused("no_price", `Set what the work on ${unpriced.l.part_number ?? unpriced.l.description} costs first.`);
      // A lot price is charged once: later pieces of the same lot are covered by it.
      const billed = due.filter((x) => x.l.price_basis === "piece" || Number(x.l.qty_invoiced) === 0);
      for (const { l, qty } of due) {
        await trx.updateTable("customer_material_lines").set({ qty_invoiced: q4(Number(l.qty_invoiced) + qty), updated_at: new Date() }).where("id", "=", l.id).execute();
      }
      if (!billed.length) return null;
      const row = await trx.insertInto("customer_material_invoices")
        .values({ receipt_id: receiptId, lines: JSON.stringify(billed.map((x) => ({ line_id: x.l.id, qty: x.qty }))), sales_order_id: null, created_by: userId })
        .returningAll().executeTakeFirstOrThrow();
      await log({ orgId, userId, action: "receipt_invoiced", ref: refOf(receiptId), diff: { pieces: due.reduce((s, x) => s + x.qty, 0) } });
      return row;
    });
    if (!bill) throw new Refused("nothing_to_invoice", "The lot price already covers these pieces, so there is nothing more to invoice.");
    const lines = await db.selectFrom("customer_material_lines").selectAll().where("id", "in", bill.lines.map((x) => x.line_id)).execute();
    const known = receipt.customer_id ? await platform().entities.lookup(orgId, "sales:customer", receipt.customer_id) : null;
    const customerId = known?.id ?? await customerNamed(orgId, receipt.customer_name);
    const event = { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" as const }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" as const };
    const order = (await platform().actions.invoke("sales:create-order", {
      orgId, userId, scope: "workspace", event,
      args: {
        source: { name: "customer-material", ref: bill.id },
        customer: { name: receipt.customer_name, ...(customerId ? { id: customerId } : {}) },
        status: "confirmed",
        notes: [`Work on your parts, receipt ${receipt.receipt_number}`, receipt.customer_po ? `Your PO ${receipt.customer_po}` : null].filter(Boolean).join(". "),
        items: bill.lines.map((x) => {
          const l = lines.find((y) => y.id === x.line_id)!;
          const lot = l.price_basis === "lot";
          return {
            description: [l.service ?? "Processing", `on ${lot ? `${x.qty} ` : ""}${[l.part_number, l.description].filter(Boolean).join(" ")}`, receipt.customer_po ? `(PO ${receipt.customer_po})` : null].filter(Boolean).join(" "),
            qty: lot ? 1 : x.qty, unit_price: Number(l.unit_price),
          };
        }),
      },
    })) as { ok?: boolean; orderId?: string; error?: string } | null;
    if (!order?.ok || !order.orderId) throw new Refused("not_invoiced", order?.error ?? "Sales did not take the invoice. Press it again: nothing is billed twice.");
    const invoice = (await platform().actions.invoke("sales:prepare-document", {
      orgId, userId, entity: { kind: "sales:order", id: order.orderId }, event,
      args: { kind: "invoice", shop_name: input.shop_name ?? (await platform().orgs.get(orgId))?.name ?? "Invoice", tax_rate: input.tax_rate, ...(input.deadline ? { deadline: input.deadline } : {}) },
    })) as { ok?: boolean; error?: string } | null;
    // The bill stays open until it has a number, so pressing again finishes it.
    if (!invoice?.ok) throw new Refused("not_invoiced", invoice?.error ?? "Sales did not number the invoice. Press it again: nothing is billed twice.");
    await db.updateTable("customer_material_invoices").set({ sales_order_id: order.orderId }).where("id", "=", bill.id).execute();
    return { order_id: order.orderId, invoice };
  });
}
