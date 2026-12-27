// What a purchase order puts on the form a shop can lay out.
import { platform } from "@cobblr/platform-contract";
import type { PrintFormData, PrintFormDecl } from "@cobblr/platform-contract/print-form";
import { formatStoredMoney, fieldCurrency } from "@cobblr/platform-contract/money";
import type { Kysely } from "kysely";
import type { PurchasesDB } from "./db.js";
import { orderFigures } from "./order-money.js";

const db = async (orgId: string) => (await platform().tenants.getDb(orgId)) as unknown as Kysely<PurchasesDB>;

async function data(orgId: string, orderId: string, userId: string | null): Promise<PrintFormData | null> {
  const conn = await db(orgId);
  const order = await conn.selectFrom("purchases_orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return null;
  const items = await conn.selectFrom("purchases_order_items").selectAll().where("order_id", "=", order.id).orderBy("created_at").orderBy("id").execute();
  const vendor = order.vendor_id ? await conn.selectFrom("purchases_vendors").selectAll().where("id", "=", order.vendor_id).executeTakeFirst() : null;
  const [figures] = await orderFigures(orgId, conn, [order]);
  const currency = figures!.currency;
  const money = (n: number, c = currency) => formatStoredMoney(n, "amount", { currency: c, locale: "en" }) ?? "";
  const added = await platform().fields.labelled({ orgId, kind: order.instance === "purchases" ? "purchases:order" : `${order.instance}:item`, values: order.metadata });
  const day = order.ordered_at ? String(order.ordered_at).slice(0, 10) : await platform().accounts.dayFor(userId);
  return {
    title: "Purchase order",
    number: order.order_number || "",
    blocks: {
      shop: [(await platform().orgs.get(orgId))?.name ?? ""],
      vendor: [vendor?.name ?? order.vendor ?? "Not recorded", ...(vendor?.contact ? [vendor.contact] : []), ...(vendor?.account_number ? [`Our account: ${vendor.account_number}`] : [])],
      details: [`Ordered: ${day}`, ...(order.expected_arrival ? [`Needed by: ${String(order.expected_arrival).slice(0, 10)}`] : [])],
      added: added.map((f) => `${f.label}: ${f.value}`),
      totals: [
        ...(figures!.shipping_total ? [`Shipping: ${money(figures!.shipping_total)}`] : []),
        figures!.total === null ? "Total: not every line has a price" : `Total (${currency}): ${money(figures!.total)}`,
        ...(figures!.unpriced_lines ? [`${figures!.unpriced_lines} without a price`] : []),
      ],
    },
    rows: items.map((i) => {
      const unit = i.unit_cost === null ? null : { amount: Number(i.unit_cost), currency: fieldCurrency(i.metadata, "unit_cost", currency) };
      const stated = i.line_amount === null ? null : Number(i.line_amount);
      const total = stated ?? (unit ? unit.amount * Number(i.qty) : null);
      return {
        description: i.description || "Item",
        qty: String(Number(i.qty)),
        price: unit ? money(unit.amount, unit.currency) : "",
        total: total === null ? "" : money(total, unit?.currency ?? currency),
      };
    }),
  };
}

export const PURCHASE_ORDER_FORM: PrintFormDecl = {
  id: "purchases:order",
  module: "purchases",
  label: "Purchase order",
  kind: "purchases:order",
  blocks: [
    { id: "shop", label: "Your shop", kind: "letterhead" },
    { id: "vendor", label: "Supplier", kind: "fields" },
    { id: "details", label: "Details", kind: "fields" },
    { id: "added", label: "Your added fields", kind: "fields", optional: true },
    { id: "lines", label: "Lines", kind: "table", locked: true },
    { id: "totals", label: "Totals", kind: "totals" },
    { id: "terms", label: "Terms", kind: "text", optional: true, text: "Please confirm this order and the date you will ship." },
    { id: "signature", label: "Signature line", kind: "signature", optional: true, text: "Approved by" },
  ],
  columns: [
    { id: "description", label: "Description", locked: true },
    { id: "qty", label: "Quantity", locked: true, align: "right" },
    { id: "price", label: "Unit price", align: "right" },
    { id: "total", label: "Line total", align: "right" },
  ],
  async records(orgId) {
    const conn = await db(orgId);
    const rows = await conn.selectFrom("purchases_orders").select(["id", "order_number", "vendor"]).orderBy("created_at", "desc").limit(20).execute();
    return rows.map((o) => ({ id: o.id, label: [o.order_number || "Order", o.vendor].filter(Boolean).join(" · ") }));
  },
  data,
};
