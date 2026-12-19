import { parseCsv } from "@cobblr/platform-contract/csv";
import { fieldDay } from "@cobblr/platform-contract/field-day";

// Reading a file of past orders. Pure: the handler (api/import-orders-action.ts)
// does the filing. Two shapes in, one out:
//   JSON  an order, a list of orders, or { orders: [...] }, each
//         { vendor, order_number, url, ordered_at, arrived_at, status,
//           shipping_cost, total_cost, notes, items: [{ qty, unit_cost,
//           description?, part: { name } }] }
//   CSV   one row per line; the order's columns repeat on each of its rows.
//         vendor, order_number, ordered_at, arrived_at, status, shipping_cost,
//         total_cost, notes, url, description (or item, part, name), qty, unit_cost

export interface ImportLine {
  description: string;
  qty: number;
  unit_cost: number | null;
}

export interface ImportOrder {
  vendor: string;
  order_number: string | null;
  url: string | null;
  ordered_at: string | null;
  arrived_at: string | null;
  status: "planned" | "ordered" | "in-transit" | "arrived" | "cancelled";
  shipping_cost: number | null;
  total_cost: number | null;
  notes: string | null;
  lines: ImportLine[];
}

export interface ReadOrders {
  orders: ImportOrder[];
  problems: string[];
}

const STATUS: Record<string, ImportOrder["status"]> = {
  planned: "planned",
  ordered: "ordered",
  "in-transit": "in-transit",
  in_transit: "in-transit",
  "in transit": "in-transit",
  shipped: "in-transit",
  arrived: "arrived",
  delivered: "arrived",
  received: "arrived",
  cancelled: "cancelled",
  canceled: "cancelled",
};

const text = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const t = String(v).trim();
  return t ? t : null;
};

/** "$1,234.50" and 1234.5 are the same amount; anything else is not an amount. */
export function amountOf(v: unknown): number | null | "bad" {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : "bad";
  const t = String(v).trim().replace(/^[$€£¥\s]+/, "").replace(/,/g, "");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : "bad";
}

function dayOf(v: unknown, what: string, where: string, problems: string[]): string | null {
  const t = text(v);
  if (!t) return null;
  const d = fieldDay(t);
  if (!d) problems.push(`${where}: ${what} "${t}" is not a date (use YYYY-MM-DD)`);
  return d;
}

function numberOf(v: unknown, what: string, where: string, problems: string[]): number | null {
  const n = amountOf(v);
  if (n === "bad") {
    problems.push(`${where}: ${what} "${String(v)}" is not an amount`);
    return null;
  }
  return n;
}

function statusOf(v: unknown, where: string, problems: string[], arrivedAt: string | null): ImportOrder["status"] {
  const t = text(v);
  if (!t) return arrivedAt ? "arrived" : "ordered";
  const s = STATUS[t.toLowerCase()];
  if (!s) problems.push(`${where}: status "${t}" is not one of planned, ordered, in-transit, arrived, cancelled`);
  return s ?? "ordered";
}

function build(raw: Record<string, unknown>, lines: ImportLine[], where: string, problems: string[]): ImportOrder | null {
  const vendor = text(raw.vendor);
  if (!vendor) {
    problems.push(`${where}: no vendor`);
    return null;
  }
  const label = `${where} (${vendor}${text(raw.order_number) ? ` ${text(raw.order_number)}` : ""})`;
  const ordered_at = dayOf(raw.ordered_at, "ordered_at", label, problems);
  const arrived_at = dayOf(raw.arrived_at, "arrived_at", label, problems);
  if (lines.length === 0) problems.push(`${label}: no lines`);
  return {
    vendor,
    order_number: text(raw.order_number),
    url: text(raw.url),
    ordered_at,
    arrived_at,
    status: statusOf(raw.status, label, problems, arrived_at),
    shipping_cost: numberOf(raw.shipping_cost, "shipping_cost", label, problems),
    total_cost: numberOf(raw.total_cost, "total_cost", label, problems),
    notes: text(raw.notes),
    lines,
  };
}

function lineOf(raw: Record<string, unknown>, where: string, problems: string[]): ImportLine | null {
  const part = raw.part && typeof raw.part === "object" ? (raw.part as Record<string, unknown>) : {};
  const description = text(raw.description) ?? text(raw.item) ?? text(raw.name) ?? text(part.name);
  if (!description) {
    problems.push(`${where}: a line has no description or part name`);
    return null;
  }
  const qtyRaw = raw.qty === undefined || raw.qty === "" ? 1 : Number(raw.qty);
  if (!Number.isFinite(qtyRaw) || qtyRaw <= 0) {
    problems.push(`${where}: "${description}" has a quantity of ${String(raw.qty)}`);
    return null;
  }
  return { description: description.slice(0, 500), qty: qtyRaw, unit_cost: numberOf(raw.unit_cost, "unit_cost", `${where} "${description}"`, problems) };
}

export function ordersFromJson(value: unknown): ReadOrders {
  const problems: string[] = [];
  const list = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as { orders?: unknown }).orders)
      ? (value as { orders: unknown[] }).orders
      : value && typeof value === "object"
        ? [value]
        : [];
  const orders: ImportOrder[] = [];
  list.forEach((o, i) => {
    const where = `order ${i + 1}`;
    if (!o || typeof o !== "object") return void problems.push(`${where}: not an order`);
    const raw = o as Record<string, unknown>;
    const items = Array.isArray(raw.items) ? raw.items : Array.isArray(raw.lines) ? raw.lines : [];
    const lines = items.flatMap((it) => {
      if (!it || typeof it !== "object") return [];
      const l = lineOf(it as Record<string, unknown>, where, problems);
      return l ? [l] : [];
    });
    const built = build(raw, lines, where, problems);
    if (built) orders.push(built);
  });
  if (list.length === 0) problems.push("nothing to import: no orders found");
  return { orders, problems };
}

const COLUMN: Record<string, string> = {
  vendor: "vendor", supplier: "vendor", shop: "vendor",
  order_number: "order_number", order: "order_number", "order number": "order_number", invoice: "order_number", "invoice number": "order_number",
  ordered_at: "ordered_at", ordered: "ordered_at", date: "ordered_at", "order date": "ordered_at",
  arrived_at: "arrived_at", arrived: "arrived_at", delivered: "arrived_at", "arrival date": "arrived_at",
  status: "status",
  shipping_cost: "shipping_cost", shipping: "shipping_cost",
  total_cost: "total_cost", total: "total_cost",
  notes: "notes", url: "url",
  description: "description", item: "description", part: "description", name: "description",
  qty: "qty", quantity: "qty",
  unit_cost: "unit_cost", price: "unit_cost", "unit price": "unit_cost",
};

export function ordersFromCsv(csv: string): ReadOrders {
  const problems: string[] = [];
  const rows = parseCsv(csv.replace(/^\uFEFF/, ""));
  const head = (rows.shift() ?? []).map((h) => COLUMN[h.trim().toLowerCase()] ?? "");
  if (!head.includes("vendor") || !head.includes("description")) {
    return { orders: [], problems: ["the CSV needs a header row with at least vendor and description (or item) columns"] };
  }
  const groups = new Map<string, { raw: Record<string, unknown>; lines: ImportLine[]; first: number }>();
  rows.forEach((cells, i) => {
    if (cells.every((c) => !c.trim())) return;
    const row: Record<string, unknown> = {};
    head.forEach((h, j) => {
      if (h && cells[j] !== undefined && cells[j]!.trim() !== "") row[h] = cells[j];
    });
    const where = `row ${i + 2}`;
    const key = [String(row.vendor ?? "").toLowerCase(), String(row.order_number ?? row.ordered_at ?? "")].join("|");
    const g = groups.get(key) ?? { raw: {}, lines: [], first: i + 2 };
    for (const [k, v] of Object.entries(row)) if (!["description", "qty", "unit_cost"].includes(k) && g.raw[k] === undefined) g.raw[k] = v;
    const line = lineOf(row, where, problems);
    if (line) g.lines.push(line);
    groups.set(key, g);
  });
  const orders: ImportOrder[] = [];
  for (const g of groups.values()) {
    const o = build(g.raw, g.lines, `row ${g.first}`, problems);
    if (o) orders.push(o);
  }
  if (groups.size === 0) problems.push("nothing to import: no rows found");
  return { orders, problems };
}
