// What a sales order puts on the forms a shop can lay out: quote, invoice,
// packing slip and certificate of conformance.
import { platform } from "@cobblr/platform-contract";
import type { PrintBlockDecl, PrintColumnDecl, PrintFormData, PrintFormDecl } from "@cobblr/platform-contract/print-form";
import { formatStoredMoney } from "@cobblr/platform-contract/money";
import type { Kysely } from "kysely";
import type { SalesDB } from "./db.js";
import { orderPo } from "./customer-po.js";
import { salesDocument, type DocumentPayment, type SalesDocument } from "./invoice.js";

const db = async (orgId: string) => (await platform().tenants.getDb(orgId)) as unknown as Kysely<SalesDB>;

const money = (n: number, currency: string) => formatStoredMoney(n, "amount", { currency, locale: "en" }) ?? "";

const LINE_COLUMNS: PrintColumnDecl[] = [
  { id: "description", label: "Description", locked: true },
  { id: "qty", label: "Quantity", locked: true, align: "right" },
  { id: "unit", label: "Unit" },
  { id: "price", label: "Unit price", align: "right" },
  { id: "total", label: "Line total", align: "right" },
];

const money_blocks = (second: PrintBlockDecl[]): PrintBlockDecl[] => [
  { id: "shop", label: "Your shop", kind: "letterhead" },
  { id: "customer", label: "Customer", kind: "fields" },
  { id: "details", label: "Details", kind: "fields" },
  { id: "added", label: "Your added fields", kind: "fields", optional: true },
  { id: "lines", label: "Lines", kind: "table", locked: true },
  { id: "totals", label: "Totals", kind: "totals", locked: true },
  ...second,
  { id: "signature", label: "Signature line", kind: "signature", optional: true, text: "Accepted by" },
];

export const QUOTE_BLOCKS = money_blocks([{ id: "terms", label: "Terms", kind: "text", optional: true, text: "Prices are valid until the date shown." }]);
export const INVOICE_BLOCKS = money_blocks([
  { id: "payment", label: "Payment", kind: "totals" },
  { id: "terms", label: "Payment terms", kind: "text", optional: true, text: "Please pay by the due date." },
]);
export const MONEY_COLUMNS = LINE_COLUMNS;

/** A prepared quote or invoice as form data: the saved figures, never the order's current ones. */
export function documentFormData(d: SalesDocument, payment: DocumentPayment, added: string[] = []): PrintFormData {
  return {
    title: d.kind === "quote" ? "Quote" : "Invoice",
    number: d.number,
    blocks: {
      shop: [d.shop_name],
      customer: [d.customer, ...(d.customer_address ? d.customer_address.split("\n") : [])],
      details: [`Order: ${d.reference}`, ...(d.kind === "invoice" && d.customer_po ? [`Your PO: ${d.customer_po}`] : []), `${d.kind === "quote" ? "Prepared" : "Issued"}: ${d.date}`, ...(d.deadline ? [`${d.kind === "quote" ? "Valid until" : "Due"}: ${d.deadline}`] : [])],
      added,
      totals: [`Subtotal (${d.currency}): ${money(d.subtotal, d.currency)}`, ...(d.tax_rate ? [`Tax (${d.tax_rate}%): ${money(d.tax, d.currency)}`] : []), `Total (${d.currency}): ${money(d.total, d.currency)}`],
      payment: d.kind === "invoice" ? [`Payment: ${payment.paid ? "Paid" : "Not marked paid"}`, ...(payment.paid ? [`Payment date: ${payment.paid_on || "Not recorded"}`] : [])] : [],
    },
    rows: d.lines.map((l) => ({ description: l.description, qty: String(l.qty), unit: l.unit, price: money(l.price!, d.currency), total: money(l.total!, d.currency) })),
  };
}

async function orderOf(orgId: string, orderId: string, userId: string | null) {
  const conn = await db(orgId);
  const order = await conn.selectFrom("sales_orders").selectAll().where("id", "=", orderId).executeTakeFirst();
  if (!order) return null;
  const rawItems = await conn.selectFrom("sales_order_items").selectAll().where("order_id", "=", order.id).orderBy("created_at").orderBy("id").execute();
  const references = [order.customer_id, ...rawItems.map((i) => i.part_id)].filter((id): id is string => !!id);
  const hidden = userId ? await platform().recordAccess.hiddenFrom(orgId, userId, references) : new Set(references);
  const customerHidden = !!order.customer_id && hidden.has(order.customer_id);
  const items = rawItems.map((i) => i.part_id && hidden.has(i.part_id) ? { ...i, description: "Something you can't open" } : i);
  if (customerHidden) {
    order.customer_name = "Something you can't open";
    order.shipping_address = null;
  }
  const customer = !customerHidden && order.customer_id ? await conn.selectFrom("sales_customers").selectAll().where("id", "=", order.customer_id).executeTakeFirst() : null;
  return { conn, order, items, customer, customerHidden, hidden };
}

export const addedLines = async (orgId: string, instance: string, metadata: Record<string, unknown>, viewer?: { userId: string; role: string }) =>
  (await platform().fields.labelled({ orgId, kind: instance === "sales" ? "sales:order" : `${instance}:item`, values: metadata, viewer })).map((f) => `${f.label}: ${f.value}`);

async function records(orgId: string, userId: string | null) {
  const conn = await db(orgId);
  const rows = await conn.selectFrom("sales_orders").select(["id", "order_number", "customer_name", "customer_id"]).orderBy("created_at", "desc").limit(20).execute();
  const references = rows.flatMap((o) => o.customer_id ? [o.customer_id] : []);
  const hidden = userId ? await platform().recordAccess.hiddenFrom(orgId, userId, references) : new Set(references);
  return rows.map((o) => ({ id: o.id, label: [o.order_number || "Order", o.customer_id && hidden.has(o.customer_id) ? "Something you can't open" : o.customer_name].filter(Boolean).join(" · ") }));
}

/** A quote or invoice that was prepared keeps its figures; before that, the
 *  order as it stands, unnumbered, so a layout can be tried. */
async function documentData(kind: "quote" | "invoice", orgId: string, orderId: string, userId: string | null): Promise<PrintFormData | null> {
  const found = await orderOf(orgId, orderId, userId);
  if (!found) return null;
  const { conn, order, items, customer } = found;
  const payment: DocumentPayment = { paid: order.paid, paid_on: order.paid && order.paid_at ? await platform().accounts.dayFor(userId, { now: order.paid_at }) : null };
  const added = await addedLines(orgId, order.instance, order.metadata);
  const saved = await conn.selectFrom("sales_order_documents").select("snapshot").where("order_id", "=", order.id).where("kind", "=", kind).executeTakeFirst();
  if (saved) {
    const snapshot = { ...saved.snapshot };
    if (found.customerHidden) {
      snapshot.customer = "Something you can't open";
      snapshot.customer_address = null;
      snapshot.customer_po = null;
    }
    // Saved lines have no subject ids. Keep their figures, but withhold their
    // wording when a linked part cannot be opened.
    if (items.some((i) => i.part_id && found.hidden.has(i.part_id))) snapshot.lines = snapshot.lines.map((line) => ({ ...line, description: "Something you can't open" }));
    return documentFormData(snapshot, payment, added);
  }
  const priced = items.filter((i) => i.unit_price !== null);
  if (!priced.length) return { title: kind === "quote" ? "Quote" : "Invoice", number: "(not prepared)", blocks: { added, customer: [order.customer_name || "Not recorded"] }, rows: items.map((i) => ({ description: i.description || "Item", qty: String(Number(i.qty)) })) };
  const draft = salesDocument({ ...order, items: priced }, await platform().money.currency(orgId), {
    kind,
    number: "(not prepared)",
    shop_name: (await platform().orgs.get(orgId))?.name ?? "",
    date: await platform().accounts.dayFor(userId),
    deadline: null,
    tax_rate: 0,
    customer_address: customer?.address ?? null,
    ...(kind === "invoice" && !found.customerHidden ? { customer_po: orderPo(order) } : {}),
  });
  return documentFormData(draft, payment, added);
}

async function shipmentData(form: "slip" | "certificate", orgId: string, orderId: string, userId: string | null): Promise<PrintFormData | null> {
  const found = await orderOf(orgId, orderId, userId);
  if (!found) return null;
  const { order, items, customer } = found;
  const address = order.shipping_address || customer?.address || "";
  return {
    title: form === "slip" ? "Packing slip" : "Certificate of conformance",
    number: order.order_number || "",
    blocks: {
      shop: [(await platform().orgs.get(orgId))?.name ?? ""],
      customer: [order.customer_name || "Not recorded", ...(address ? address.split("\n") : [])],
      details: [
        `Order: ${order.order_number || order.id}`,
        `Date: ${await platform().accounts.dayFor(userId)}`,
        ...(order.tracking_number ? [`Tracking: ${[order.carrier, order.tracking_number].filter(Boolean).join(" ")}`] : []),
      ],
      added: await addedLines(orgId, order.instance, order.metadata),
    },
    rows: items.map((i) => ({
      description: i.description || "Item",
      qty: String(Number(i.qty)),
      shipped: String(Number(i.qty_fulfilled)),
      price: i.unit_price === null ? "" : String(Number(i.unit_price)),
    })),
  };
}

const SHIP_COLUMNS: PrintColumnDecl[] = [
  { id: "description", label: "Description", locked: true },
  { id: "qty", label: "Ordered", align: "right" },
  { id: "shipped", label: "Shipped", align: "right" },
];

const shipmentBlocks = (wording: PrintBlockDecl[]): PrintBlockDecl[] => [
  { id: "shop", label: "Your shop", kind: "letterhead" },
  { id: "customer", label: "Ship to", kind: "fields" },
  { id: "details", label: "Details", kind: "fields" },
  { id: "added", label: "Your added fields", kind: "fields", optional: true },
  { id: "lines", label: "Lines", kind: "table", locked: true },
  ...wording,
];

export const SALES_PRINT_FORMS: PrintFormDecl[] = [
  { id: "sales:quote", module: "sales", label: "Quote", kind: "sales:order", blocks: QUOTE_BLOCKS, columns: MONEY_COLUMNS, records, data: (o, r, u) => documentData("quote", o, r, u) },
  { id: "sales:invoice", module: "sales", label: "Invoice", kind: "sales:order", blocks: INVOICE_BLOCKS, columns: MONEY_COLUMNS, records, data: (o, r, u) => documentData("invoice", o, r, u) },
  {
    id: "sales:packing-slip",
    module: "sales",
    label: "Packing slip",
    kind: "sales:order",
    blocks: shipmentBlocks([{ id: "signature", label: "Signature line", kind: "signature", optional: true, text: "Received by" }]),
    columns: SHIP_COLUMNS,
    records,
    data: (o, r, u) => shipmentData("slip", o, r, u),
  },
  {
    id: "sales:certificate",
    module: "sales",
    label: "Certificate of conformance",
    kind: "sales:order",
    blocks: shipmentBlocks([
      { id: "statement", label: "Statement", kind: "text", text: "We certify that the items listed above were made and inspected as ordered." },
      { id: "signature", label: "Signature line", kind: "signature", text: "Certified by" },
    ]),
    columns: SHIP_COLUMNS,
    records,
    data: (o, r, u) => shipmentData("certificate", o, r, u),
  },
];

export function registerSalesPrintForms(): void {
  for (const form of SALES_PRINT_FORMS) platform().printForms.register(form);
}
