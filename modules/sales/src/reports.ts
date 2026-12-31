// The reports a shop runs every week, from what Sales already keeps: what is open, what is late, what is
// owed and how old, whether orders went out on time, and what each order made. Each one is a list of rows
// with named columns, so the page, the CSV and the assistant all read the same thing. The money is
// orderMoney, the answer the order page gives; nothing is added up a second way.

import { platform } from "@cobblr/platform-contract";
import { sql, type Kysely, type Selectable } from "kysely";
import { toCsv } from "@cobblr/platform-contract/csv";
import { arrivedEverywhere, daysUntil } from "@cobblr/platform-contract/day";
import { addMoney, centsFromAmount, formatMoney, roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { SalesDB, SalesOrderItemsTable } from "./db.js";
import { readsPaid } from "./reads-paid.js";
import { moneyOfOrders, type OrderMoney } from "./returns.js";
import { invoicedOrderIds, owedClass, OWED_MEANS, whatWasSold } from "./owed.js";

export const REPORT_KINDS = ["open-orders", "late-orders", "owed", "on-time-delivery", "margin"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export const isReportKind = (v: unknown): v is ReportKind => (REPORT_KINDS as readonly string[]).includes(String(v));

export interface ReportColumn { key: string; label: string; type: "text" | "date" | "number" | "money" | "percent" }
export interface Report {
  kind: ReportKind;
  title: string;
  about: string;
  columns: ReportColumn[];
  rows: Array<Record<string, string | number | null>>;
  /** Per currency, what the money columns add up to. */
  totals: Array<{ currency: string; figures: Record<string, number> }>;
  /** Something the reader must know to trust the rows. */
  note: string | null;
}

export interface ReportOrder {
  id: string;
  customer_id?: string | null;
  /** The first line's words and how many more, for a row a person knows the job by. */
  what?: string | null;
  /** True when an invoice has been made for it: only then is what is unpaid owed. */
  invoiced?: boolean;
  /** The day it was handed over, however it was: shipped, or closed straight from ready. */
  handed_over_at?: string | null;
  /** True when that day is the day it was closed, because no shipping day was written. */
  handed_over_from_close?: boolean;
  order_number: string | null;
  customer_name: string | null;
  status: string;
  order_date: string | null;
  due_date: string | null;
  shipped_at: string | null;
  money: OrderMoney;
  /** What the lines cost where their parts say; null when cost is not readable to this person at all. */
  cost: { known: number; lines_without_cost: number } | null;
}

const col = (key: string, label: string, type: ReportColumn["type"] = "text"): ReportColumn => ({ key, label, type });
const day = (v: string | null) => (v ? v.slice(0, 10) : null);
const sumBy = (rows: ReadonlyArray<{ currency: string; value: number }>) => {
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.currency, addMoney(by.get(r.currency) ?? 0, r.value, r.currency));
  return by;
};

/** Open means being made or ready and not yet with the customer: the orders the due-date reminders watch. */
export const isOpen = (status: string) => status === "confirmed" || status === "fulfilled";

type OnTimeBy = "month" | "week";
export const isOnTimeBy = (v: unknown): v is OnTimeBy => v === "month" || v === "week";

export function buildReport(kind: ReportKind, orders: readonly ReportOrder[], today: string, by: OnTimeBy = "month"): Report {
  switch (kind) {
    case "open-orders": return openOrders(orders.filter((o) => isOpen(o.status)), today, false);
    case "late-orders": return openOrders(orders.filter((o) => isOpen(o.status) && !!o.due_date && daysUntil(o.due_date, today) < 0), today, true);
    case "owed": return owed(orders, today);
    case "on-time-delivery": return onTime(orders, by);
    case "margin": return margin(orders);
  }
}

function openOrders(list: ReportOrder[], today: string, lateOnly: boolean): Report {
  const rows = list.map((o) => {
    const left = o.due_date ? daysUntil(o.due_date, today) : null;
    return { order_id: o.id, customer_id: o.customer_id ?? null, order: o.order_number, customer: o.customer_name, what: o.what ?? null, status: o.status, order_date: day(o.order_date), due_date: day(o.due_date), days_late: left !== null && left < 0 ? -left : 0, currency: o.money.currency, total: o.money.net_total };
  }).sort((a, b) => (b.days_late - a.days_late) || String(a.due_date ?? "9999").localeCompare(String(b.due_date ?? "9999")) || String(a.order).localeCompare(String(b.order)));
  const totals = [...sumBy(rows.map((r) => ({ currency: r.currency, value: r.total })))].map(([currency, total]) => ({ currency, figures: { total: roundMoneyAmount(total, currency) } }));
  return {
    kind: lateOnly ? "late-orders" : "open-orders",
    title: lateOnly ? "Late orders" : "Open orders",
    about: lateOnly ? "Orders being made or ready that were due before today, the latest first." : "Orders being made or ready and not yet shipped, the most overdue first, then by due date.",
    columns: [col("order", "Order"), col("customer", "Customer"), col("what", "What"), col("status", "Status"), col("order_date", "Ordered", "date"), col("due_date", "Due", "date"), col("days_late", "Days late", "number"), col("currency", "Currency"), col("total", "Value", "money")],
    rows, totals,
    note: list.some((o) => !o.due_date) && !lateOnly ? "Orders with no due date are listed last and never count as late." : null,
  };
}

/** Days since the order was placed, in the bands a shop chases by. */
export const band = (days: number | null): string => (days === null ? "No date" : days <= 30 ? "0 to 30 days" : days <= 60 ? "31 to 60 days" : days <= 90 ? "61 to 90 days" : "Over 90 days");

function owed(orders: readonly ReportOrder[], today: string): Report {
  const rows = orders.filter((o) => owedClass(o.status, !!o.invoiced, o.money.owed) === "owed").map((o) => {
    const age = o.order_date ? Math.max(0, -daysUntil(o.order_date.slice(0, 10), today)) : null;
    return { order_id: o.id, customer_id: o.customer_id ?? null, customer: o.customer_name, order: o.order_number, what: o.what ?? null, order_date: day(o.order_date), age_days: age, band: band(age), state: o.money.state === "part" ? "Part paid" : "Unpaid", currency: o.money.currency, owed: o.money.owed };
  }).sort((a, b) => (b.age_days ?? -1) - (a.age_days ?? -1) || String(a.customer).localeCompare(String(b.customer)));
  const totals = [...sumBy(rows.map((r) => ({ currency: r.currency, value: r.owed })))].map(([currency, owedTotal]) => ({ currency, figures: { owed: roundMoneyAmount(owedTotal, currency) } }));
  const unbilled = orders.filter((o) => owedClass(o.status, !!o.invoiced, o.money.owed) === "made-not-invoiced");
  const unbilledSums = [...sumBy(unbilled.map((o) => ({ currency: o.money.currency, value: o.money.owed })))].map(([c, v]) => formatMoney(centsFromAmount(roundMoneyAmount(v, c)), { currency: c }));
  return {
    kind: "owed", title: "What is owed", about: "Invoices with money still to come in, oldest first, in the bands a shop chases by (counted from the order date).",
    columns: [col("customer", "Customer"), col("order", "Order"), col("what", "What"), col("order_date", "Ordered", "date"), col("age_days", "Days old", "number"), col("band", "Band"), col("state", "Paid"), col("currency", "Currency"), col("owed", "Owed", "money")],
    rows, totals,
    note: [OWED_MEANS, unbilled.length ? `Made, not invoiced: ${unbilled.length} order${unbilled.length === 1 ? "" : "s"}, ${unbilledSums.join(" and ")}; not counted above.` : null, "Ages count from the order date: Sales does not keep a separate invoice due date."].filter(Boolean).join(" "),
  };
}

const monthOf = (v: string) => v.slice(0, 7);
/** The first day of the week a day falls in, a week starting on the first day of the ISO week. */
const weekOf = (v: string) => {
  const d = new Date(`${v.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

function onTime(orders: readonly ReportOrder[], by: OnTimeBy): Report {
  const handed = (o: ReportOrder) => o.handed_over_at ?? o.shipped_at;
  const sent = orders.filter((o) => handed(o) && o.due_date && o.status !== "cancelled");
  const groups = new Map<string, { shipped: number; on_time: number }>();
  for (const o of sent) {
    const m = by === "week" ? weekOf(handed(o)!) : monthOf(handed(o)!);
    const x = groups.get(m) ?? { shipped: 0, on_time: 0 };
    x.shipped++;
    // On the due day counts as on time; the day it was handed over is the day it went out or was collected.
    if (handed(o)!.slice(0, 10) <= o.due_date!.slice(0, 10)) x.on_time++;
    groups.set(m, x);
  }
  const key = by === "week" ? "week" : "month";
  const rows = [...groups].sort((a, b) => b[0].localeCompare(a[0])).map(([k, x]) => ({ [key]: k, shipped: x.shipped, on_time: x.on_time, late: x.shipped - x.on_time, percent_on_time: Math.round((x.on_time / x.shipped) * 1000) / 10 }));
  const all = rows.reduce((n, r) => ({ shipped: n.shipped + r.shipped, on_time: n.on_time + r.on_time }), { shipped: 0, on_time: 0 });
  const skipped = orders.filter((o) => handed(o) && !o.due_date && o.status !== "cancelled").length;
  const fromClose = sent.filter((o) => o.handed_over_from_close).length;
  return {
    kind: "on-time-delivery", title: "On-time delivery", about: `Of the orders handed over each ${by}, shipped or collected, how many went on or before their due date.`,
    columns: [col(key, by === "week" ? "Week starting" : "Month"), col("shipped", "Handed over", "number"), col("on_time", "On time", "number"), col("late", "Late", "number"), col("percent_on_time", "On time", "percent")],
    rows, totals: [],
    note: [
      all.shipped ? `Overall ${Math.round((all.on_time / all.shipped) * 1000) / 10}% of ${all.shipped} orders on time.` : null,
      skipped ? `${skipped} handed-over order${skipped === 1 ? " has" : "s have"} no due date and ${skipped === 1 ? "is" : "are"} not counted.` : null,
      orders.some((o) => o.status === "closed" && !handed(o)) ? `${orders.filter((o) => o.status === "closed" && !handed(o)).length} closed orders have an unknown handover day and are not counted.` : null,
      fromClose ? `${fromClose} ${fromClose === 1 ? "has" : "have"} no shipping day, so the day ${fromClose === 1 ? "it was" : "they were"} closed counts.` : null,
    ].filter(Boolean).join(" ") || null,
  };
}

function margin(orders: readonly ReportOrder[]): Report {
  const live = orders.filter((o) => o.status !== "cancelled" && o.status !== "draft");
  const seen = live.some((o) => o.cost !== null);
  const rows = live.map((o) => {
    const c = o.cost;
    const full = !!c && c.lines_without_cost === 0;
    const cost = full && c ? roundMoneyAmount(c.known, o.money.currency) : null;
    // The tax on a sale is not the shop's: what it sold for is before tax.
    const revenue = roundMoneyAmount(o.money.net_total - o.money.net_tax, o.money.currency);
    const made = full && cost !== null ? roundMoneyAmount(revenue - cost, o.money.currency) : null;
    return { order_id: o.id, customer_id: o.customer_id ?? null, order: o.order_number, customer: o.customer_name, what: o.what ?? null, status: o.status, currency: o.money.currency, revenue, cost, lines_without_cost: c ? c.lines_without_cost : null, margin: made, margin_percent: made !== null && revenue > 0 ? Math.round((made / revenue) * 1000) / 10 : null };
  }).sort((a, b) => String(b.order).localeCompare(String(a.order)));
  const counted = rows.filter((r) => r.margin !== null);
  const totals = [...sumBy(counted.map((r) => ({ currency: r.currency, value: r.margin! })))].map(([currency, m]) => ({ currency, figures: { margin: roundMoneyAmount(m, currency) } }));
  const without = rows.length - counted.length;
  return {
    kind: "margin", title: "Sold for, less parts", about: "What each order's lines sold for before tax, less what its parts cost, for the lines that name a part with a cost. Labour is not counted, so this is not the margin.",
    columns: [col("order", "Order"), col("customer", "Customer"), col("what", "What"), col("status", "Status"), col("currency", "Currency"), col("revenue", "Sold for", "money"), col("cost", "Parts cost", "money"), col("lines_without_cost", "Lines with no cost", "number"), col("margin", "Less parts", "money"), col("margin_percent", "Less parts, %", "percent")],
    rows, totals,
    note: !seen ? "No part cost can be read here, so nothing is shown. Costs come from the parts the order lines name, and only people who may see costs get this." : without ? `${without} order${without === 1 ? " has" : "s have"} a line with no part or no cost, so its figure is left empty rather than guessed. Labour is not in these figures.` : "Labour is not in these figures.",
  };
}

const SAID_ROWS = 15;

/** A report as the words of a message: the title, what the money columns add up to, and the first rows, one line each. */
export function reportText(r: Report): string {
  const money = r.columns.filter((c) => c.type === "money");
  const lines = r.rows.slice(0, SAID_ROWS).map((row) => r.columns.filter((c) => row[c.key] !== null && row[c.key] !== "").map((c) => `${c.label} ${row[c.key]}`).join(", "));
  const head = r.rows.length === 0 ? `${r.title}: nothing to report.` : `${r.title}: ${r.rows.length} row${r.rows.length === 1 ? "" : "s"}.`;
  const totals = r.totals.map((t) => `${Object.entries(t.figures).map(([k, v]) => `${money.find((c) => c.key === k)?.label ?? k} ${v.toFixed(2)}`).join(", ")} ${t.currency}`);
  return [head, ...(totals.length ? [`Totals: ${totals.join("; ")}.`] : []), ...lines, ...(r.rows.length > SAID_ROWS ? [`and ${r.rows.length - SAID_ROWS} more: open Reports on the Sales page for all of them.`] : []), ...(r.note ? [r.note] : [])].join("\n");
}

export function reportCsv(r: Report): string {
  return toCsv(r.columns.map((c) => c.label), r.rows.map((row) => r.columns.map((c) => row[c.key] ?? "")));
}

/** Every relevant order, with bounded reads and stable pagination. */
export async function loadReportOrders(db: Kysely<SalesDB>, shopCurrency: string, instance: string, costOfParts?: (partIds: string[]) => Promise<Map<string, { amount: number; currency: string }>>, selection?: { kind: ReportKind; today: string }, orgId?: string): Promise<ReportOrder[]> {
  const rows = [];
  let after: string | undefined;
  for (;;) {
    let query = db.selectFrom("sales_orders").selectAll()
    .select([readsPaid.as("paid"), sql<string | null>`order_date::text`.as("order_date"), sql<string | null>`due_date::text`.as("due_date"), sql<string | null>`shipped_at::text`.as("shipped_at")])
    .where("instance", "=", instance).where("status", "!=", "cancelled");
    if (selection?.kind === "open-orders" || selection?.kind === "late-orders") query = query.where("status", "in", ["confirmed", "fulfilled"]);
    if (selection?.kind === "late-orders") query = query.where("due_date", "<", selection.today);
    if (selection?.kind === "margin" || selection?.kind === "owed") query = query.where("status", "!=", "draft");
    if (after) query = query.where("id", ">", after);
    const batch = await query.orderBy("id").limit(1000).execute();
    rows.push(...batch);
    if (batch.length < 1000) break;
    after = batch[batch.length - 1]!.id;
  }
  const money = await moneyOfOrders(db, rows, shopCurrency);
  let costs: Map<string, { amount: number; currency: string }> | null = null;
  const invoiced = await invoicedOrderIds(db, rows.map((r) => r.id));
  const lines: Array<Pick<Selectable<SalesOrderItemsTable>, "order_id" | "part_id" | "qty" | "description">> = [];
  for (let offset = 0; offset < rows.length; offset += 1000) {
    lines.push(...await db.selectFrom("sales_order_items").select(["order_id", "part_id", "qty", "description"]).orderBy("created_at").orderBy("id").where("order_id", "in", rows.slice(offset, offset + 1000).map((r) => r.id)).execute());
  }
  if (costOfParts) {
    costs = new Map();
    const ids = [...new Set(lines.flatMap((l) => (l.part_id ? [l.part_id] : [])))];
    for (let offset = 0; offset < ids.length; offset += 1000) {
      for (const [id, cost] of await costOfParts(ids.slice(offset, offset + 1000))) costs.set(id, cost);
    }
  }
  const byOrder = new Map<string, typeof lines>();
  for (const line of lines) {
    const group = byOrder.get(line.order_id) ?? [];
    group.push(line);
    byOrder.set(line.order_id, group);
  }
  const rates = new Map<string, Promise<number | null>>();
  const rateFor = (from: string, to: string, day: string): Promise<number | null> => {
    if (from === to) return Promise.resolve(1);
    if (!orgId) return Promise.resolve(null);
    const key = `${from}:${to}:${day}`;
    let rate = rates.get(key);
    if (!rate) {
      rate = platform().money.total(orgId, [{ value: { amount: 1_000_000, currency: from }, day }], to)
        .then((turned) => turned.amount > 0 && !Object.keys(turned.excluded).length ? turned.amount / 1_000_000 : null);
      rates.set(key, rate);
    }
    return rate;
  };
  return Promise.all(rows.map(async (o) => {
    const mine = byOrder.get(o.id) ?? [];
    let known = 0;
    let missing = 0;
    for (const l of mine) {
      const c = l.part_id && costs ? costs.get(l.part_id) : undefined;
      if (c === undefined) { missing++; continue; }
      const currency = money.get(o.id)!.currency;
      const rate = await rateFor(c.currency, currency, o.order_date ?? selection?.today ?? arrivedEverywhere(new Date()));
      if (rate === null) missing++; else known += Number(l.qty) * c.amount * rate;
    }
    return { id: o.id, customer_id: o.customer_id, what: whatWasSold(mine), invoiced: invoiced.has(o.id), handed_over_at: o.shipped_at, handed_over_from_close: false, order_number: o.order_number, customer_name: o.customer_name, status: o.status, order_date: o.order_date, due_date: o.due_date, shipped_at: o.shipped_at, money: money.get(o.id)!, cost: costs ? { known, lines_without_cost: missing } : null };
  }));
}
