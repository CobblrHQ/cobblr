import type { LineAvailability } from "./availability.js";
import { toCsv } from "@cobblr/platform-contract/csv";
import type { ShortChoice, ShortLine } from "@cobblr/platform-contract/short-count";
import { fieldCurrency, formatStoredMoney, formatUnitPrice, roundMoneyAmount, totalOfLines, type LinesTotal, lineIsUnusable, notCountedWords } from "@cobblr/platform-contract/money";

interface InvoiceOrder {
  id: string;
  order_number: string | null;
  customer_name: string | null;
  order_date: string | null;
  paid?: boolean;
  metadata?: Record<string, unknown>;
  availability?: Array<Pick<LineAvailability, "line_id" | "unit">>;
  /** What came back and was refunded (returns.ts orderMoney), so the file nets them: the invoice itself stays as issued. */
  money?: { refunded: number; net_total: number };
  items: Array<{ id?: string; description: string | null; qty: string | number; unit_price: string | number | null; metadata?: Record<string, unknown> }>;
}

/** What an order's lines add up to: the one sum the order page, the invoice
 *  and the CSV all read, so none of them calls a partial total complete. */
export function orderTotal(items: ReadonlyArray<{ qty: string | number; unit_price: string | number | null; metadata?: Record<string, unknown> }>, currency: string): LinesTotal {
  return totalOfLines(items.map((it) => ({ qty: it.qty, price: it.unit_price, currency: fieldCurrency(it.metadata, "unit_price", currency) })), currency);
}

/** A line saved before the limits on a line, holding Infinity, NaN or a number too big to add up (#9322). */
export function lineCannotAddUp(line: { qty: string | number; unit_price: string | number | null }): boolean {
  return lineIsUnusable({ qty: line.qty, price: line.unit_price });
}

/** The name a file or a refusal gives such a line, so a person can find it. */
export const lineName = (line: { description?: string | null }): string => line.description?.trim() || "a line with no description";

const CHECK_THE_NUMBERS = "Check the quantities and prices before exporting.";

/** `unusable`: a document handed to a customer is refused while a line can't add up; a file names the line instead. */
function invoice(order: InvoiceOrder, fallbackCurrency: string, unusable: "refuse" | "name" = "refuse") {
  const currency = fieldCurrency(order.metadata, "total", fallbackCurrency);
  const payment = order.paid === true ? "Paid" : "Not marked paid";
  const units = new Map(order.availability?.map((a) => [a.line_id, a.unit]));
  const lines = order.items.map((it, i) => {
    const ownCurrency = fieldCurrency(it.metadata, "unit_price", currency);
    if (ownCurrency !== currency) throw new Error("Use the same currency for every invoice line before exporting.");
    const qty = Number(it.qty);
    const price = it.unit_price === null ? null : Number(it.unit_price);
    if (unusable === "refuse" && lineCannotAddUp(it)) throw new Error(`Line ${i + 1} (${lineName(it)}) has a quantity or price that can't be right, so this can't be made yet. Check the quantities and prices, then try again.`);
    const identity: { line_id?: string } = it.id ? { line_id: it.id } : {};
    return { ...identity, description: it.description || "Item", qty, unit: it.id ? units.get(it.id)?.trim() || "" : "", price, total: price === null ? null : roundMoneyAmount(qty * price, currency) };
  });
  const sum = orderTotal(order.items, currency);
  return { unpriced: sum.unpriced, impossible: sum.impossible, total: sum.complete ? sum.amount : null, reference: order.order_number || order.id, customer: order.customer_name || "Not recorded", date: order.order_date?.slice(0, 10) || "Not recorded", dateOrBlank: order.order_date?.slice(0, 10) || "", currency, payment, lines };
}

const escape = (value: unknown) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function invoiceHtml(order: InvoiceOrder, fallbackCurrency: string): string {
  const d = invoice(order, fallbackCurrency);
  const money = (n: number | null) => n === null ? "Not recorded" : escape(formatStoredMoney(n, "amount", { currency: d.currency, locale: "en" }));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invoice ${escape(d.reference)}</title>
<style>
@page { size: A4; margin: 18mm; }
body { font: 14px system-ui, sans-serif; color: #111; margin: 24px auto; max-width: 900px; padding: 0 16px; overflow-wrap: anywhere; }
h1 { font-size: 26px; } table { width: 100%; border-collapse: collapse; table-layout: fixed; }
th, td { text-align: left; padding: 8px; border-bottom: 1px solid #ccc; vertical-align: top; }
th:first-child { width: 45%; } thead { display: table-header-group; } tr { break-inside: avoid; }
.total { font-weight: bold; text-align: right; } @media print { body { margin: 0; padding: 0; max-width: none; } .instructions { display: none; } }
</style></head><body>
<p class="instructions">Choose Print in your browser, then Save as PDF to save this invoice.</p>
<h1>Invoice ${escape(d.reference)}</h1>
<p>Customer: ${escape(d.customer)}</p><p>Order date: ${escape(d.date)}</p><p>Payment: ${escape(d.payment)}</p>
<table><thead><tr><th>Description</th><th>Quantity</th><th>Unit price (${escape(d.currency)})</th><th>Line total (${escape(d.currency)})</th></tr></thead>
<tbody>${d.lines.map((it) => `<tr><td>${escape(it.description)}</td><td>${escape(it.qty)}${it.unit ? ` ${escape(it.unit)}` : ""}</td><td>${money(it.price)}</td><td>${money(it.total)}</td></tr>`).join("")}</tbody></table>
<p class="total">Total (${escape(d.currency)}): ${money(d.total)}</p>
${d.total === null ? `<p>${d.unpriced === 1 ? "1 line has" : `${d.unpriced} lines have`} no price recorded. Add ${d.unpriced === 1 ? "it" : "them"} to complete the invoice total.</p>` : ""}
</body></html>`;
}

export function invoiceCsv(order: InvoiceOrder, fallbackCurrency: string): string {
  const d = invoice(order, fallbackCurrency, "name");
  // A date column holds a date or nothing: the page says "Not recorded", a file an accounting tool reads does not.
  const common = [d.reference, d.customer, d.dateOrBlank, d.payment];
  // Refunded and the net are the order's, repeated per line like its total: count them once per order (#8790).
  const left = d.impossible > 0 ? notCountedWords(d.impossible) : null;
  const total = left ?? d.total;
  const nets = [order.money?.refunded ?? 0, left ?? (order.money ? order.money.net_total : d.total)];
  // A stored Infinity or NaN is never written into a file: the line says which of its numbers is wrong.
  const stored = (n: number | null) => (n === null || Number.isFinite(n) ? n : "not usable");
  return toCsv(["Order reference", "Customer", "Order date", "Payment status", "Line", "Description", "Quantity", "Unit", "Unit price", "Line total", "Currency", "Order total", "Refunded", "Net total"],
    d.lines.length ? d.lines.map((it, i) => [...common, i + 1, it.description, stored(it.qty), it.unit, stored(it.price), lineCannotAddUp(order.items[i]!) ? "no usable price" : it.total, d.currency, total, ...nets]) : [[...common, null, null, null, null, null, null, d.currency, total, ...nets]]);
}

export interface DocumentOptions {
  kind: "quote" | "invoice";
  number: string;
  shop_name: string;
  date: string;
  deadline: string | null;
  tax_rate: number;
  logo?: { mime: "image/png" | "image/jpeg"; base64: string } | null;
  customer_address?: string | null;
  /** A quote's other quantities and what each costs, printed under its total. */
  price_breaks?: PriceBreak[] | null;
  /** The customer's PO as it was when the invoice was issued. Absent on one issued before it was kept. */
  customer_po?: string | null;
  /** Fewer were made than ordered, and which of the two this invoice bills. For the shop: never printed. */
  short_count?: { choice: ShortChoice; lines: ShortLine[] };
}
export interface PriceBreak { qty: number; unit_price: number; total: number }
export interface SalesDocument extends DocumentOptions {
  reference: string;
  customer: string;
  currency: string;
  lines: ReturnType<typeof invoice>["lines"];
  subtotal: number;
  tax: number;
  total: number;
}
export interface DocumentPayment { paid: boolean; paid_on: string | null }

export function salesDocument(order: InvoiceOrder, currency: string, options: DocumentOptions): SalesDocument {
  const d = invoice(order, currency);
  if (!d.lines.length) throw new Error("Add at least one line before preparing a document.");
  if (d.total === null) throw new Error("Add every line's price before preparing a document.");
  if (!Number.isFinite(options.tax_rate) || options.tax_rate < 0 || options.tax_rate > 100) throw new Error("Tax must be between 0 and 100 percent.");
  const tax = roundMoneyAmount(d.total * options.tax_rate / 100, d.currency);
  const total = roundMoneyAmount(d.total + tax, d.currency);
  if (!Number.isFinite(total)) throw new Error(CHECK_THE_NUMBERS);
  return { ...structuredClone(options), reference: d.reference, customer: d.customer, currency: d.currency, lines: d.lines, subtotal: d.total, tax, total };
}

export function documentText(d: SalesDocument, payment: DocumentPayment = { paid: false, paid_on: null }): string {
  const money = (n: number) => formatStoredMoney(n, "amount", { currency: d.currency, locale: "en" });
  const lines = [d.shop_name, `${d.kind === "quote" ? "Quote" : "Invoice"} ${d.number}`, `Order: ${d.reference}`, `Customer: ${d.customer}`];
  if (d.customer_address) lines.push(d.customer_address);
  if (d.kind === "invoice" && d.customer_po) lines.push(`Your PO: ${d.customer_po}`);
  lines.push(`${d.kind === "quote" ? "Prepared" : "Issued"}: ${d.date}`);
  if (d.deadline) lines.push(`${d.kind === "quote" ? "Valid until" : "Due"}: ${d.deadline}`);
  lines.push("", ...d.lines.map(l => `${l.description} | ${l.qty}${l.unit ? ` ${l.unit}` : ""} x ${formatUnitPrice(l.price!, { currency: d.currency, locale: "en" })} | ${money(l.total!)}`));
  lines.push("", `Subtotal (${d.currency}): ${money(d.subtotal)}`);
  if (d.tax_rate) lines.push(`Tax (${d.tax_rate}%): ${money(d.tax)}`);
  lines.push(`Total (${d.currency}): ${money(d.total)}`);
  if (d.kind === "quote" && d.price_breaks?.length) {
    lines.push("", "Other quantities:");
    for (const b of d.price_breaks) lines.push(`${b.qty} x ${formatUnitPrice(b.unit_price, { currency: d.currency, locale: "en" })} | ${money(b.total)}`);
  }
  if (d.kind === "invoice") {
    lines.push(`Payment: ${payment.paid === true ? "Paid" : "Not marked paid"}`);
    if (payment.paid === true) lines.push(`Payment date: ${payment.paid_on || "Not recorded"}`);
  }
  return lines.join("\n");
}
