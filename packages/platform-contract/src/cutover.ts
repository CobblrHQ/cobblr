// Moving a whole business over: what a cutover reads, and how the module that
// owns each kind of record takes it in.
//
// core-import reads the old system's exports into these shapes and keeps which
// record every outside id became; the owning module registers a loader for each
// shape it can hold. Neither imports the other. A shape nobody has a loader for
// is said to be held back, with its totals, never dropped.
//
// One list of columns: the templates a person downloads, the reading of a file,
// the docs and the loaders all come from it.

export type CutoverColumnType = "text" | "number" | "money" | "date";
export type CutoverValue = string | number | null;
export type CutoverValues = Record<string, CutoverValue>;

export interface CutoverColumn {
  key: string;
  label: string;
  type: CutoverColumnType;
  required?: boolean;
  /** Other headings the same column goes by in an export. */
  also?: readonly string[];
  /** The value is another shape's outside id. */
  names?: CutoverEntity;
  /** On a record of several rows, this column belongs to the row, not the record. */
  line?: boolean;
  help: string;
}

export interface CutoverTemplate {
  entity: CutoverEntity;
  label: string;
  /** Tab and file names it goes by. */
  also: readonly string[];
  about: string;
  /** The columns that together are its outside id. */
  key: readonly string[];
  columns: readonly CutoverColumn[];
  /** What must come out the same on both sides: a sum of the products of these
   *  columns over every row. */
  totals: ReadonlyArray<{ key: string; label: string; of: readonly string[]; money?: boolean }>;
}

export const CUTOVER_ENTITIES = ["customers", "vendors", "parts", "stock", "customer-parts", "open-orders", "open-jobs", "receivables", "payables"] as const;
export type CutoverEntity = (typeof CUTOVER_ENTITIES)[number];

const customer = (help: string): CutoverColumn => ({ key: "customer", label: "Customer number", type: "text", required: true, names: "customers", also: ["customer", "customer id", "customer no", "cust no", "cust id", "bill to", "customer code"], help });
const partLines: readonly CutoverColumn[] = [
  { key: "part_number", label: "Part number", type: "text", line: true, also: ["part", "part no", "item", "item number", "sku"], help: "The part on this line, as the parts sheet writes it." },
  { key: "description", label: "Description", type: "text", line: true, also: ["item description", "line description"], help: "What the line is, when there is no part number or to add to it." },
  { key: "qty", label: "Quantity", type: "number", required: true, line: true, also: ["qty", "quantity ordered", "open qty", "qty open", "order qty", "quantity open"], help: "How many are still open, not how many were first asked for." },
];

/** In the order they load: what others name comes first. */
export const CUTOVER_TEMPLATES: readonly CutoverTemplate[] = [
  {
    entity: "customers", label: "Customers", also: ["customer", "customer list", "customer master", "accounts", "clients"], key: ["customer_number"], totals: [],
    about: "Everyone you sell to or work for.",
    columns: [
      { key: "customer_number", label: "Customer number", type: "text", required: true, also: ["customer id", "customer no", "cust no", "cust id", "customer code", "id", "number", "account number"], help: "The old system's number for this customer. Other sheets name the customer by it." },
      { key: "name", label: "Name", type: "text", required: true, also: ["customer name", "company", "company name", "customer"], help: "The customer's name." },
      { key: "email", label: "Email", type: "text", also: ["email address", "e-mail", "invoice email"], help: "Where invoices go." },
      { key: "phone", label: "Phone", type: "text", also: ["phone number", "telephone"], help: "Phone number." },
      { key: "address", label: "Address", type: "text", also: ["billing address", "bill to address", "street address"], help: "The whole address in one cell." },
      { key: "notes", label: "Notes", type: "text", also: ["comments", "remarks"], help: "Anything else worth keeping." },
    ],
  },
  {
    entity: "vendors", label: "Vendors", also: ["vendor", "suppliers", "supplier", "vendor list", "vendor master"], key: ["vendor_number"], totals: [],
    about: "Everyone you buy from.",
    columns: [
      { key: "vendor_number", label: "Vendor number", type: "text", required: true, also: ["vendor id", "vendor no", "vendor code", "supplier id", "supplier number", "supplier code", "id", "number"], help: "The old system's number for this vendor." },
      { key: "name", label: "Name", type: "text", required: true, also: ["vendor name", "supplier name", "company", "vendor", "supplier"], help: "The vendor's name." },
      { key: "website", label: "Website", type: "text", also: ["url", "web"], help: "Its web address." },
      { key: "account_number", label: "Our account number", type: "text", also: ["account number", "our account", "account no"], help: "Your account number with them." },
      { key: "contact", label: "Contact", type: "text", also: ["contact name", "email", "phone"], help: "Who to call or write to." },
      { key: "lead_time_days", label: "Lead time in days", type: "number", also: ["lead time", "lead days"], help: "Whole days from order to arrival." },
      { key: "notes", label: "Notes", type: "text", also: ["comments", "terms"], help: "Terms and anything else." },
    ],
  },
  {
    entity: "parts", label: "Parts", also: ["part", "items", "item master", "part master", "products", "materials"], key: ["part_number"], totals: [],
    about: "Every part and material number, with no counts. Counts go on the stock sheet.",
    columns: [
      { key: "part_number", label: "Part number", type: "text", required: true, also: ["part", "part no", "item", "item number", "item no", "sku", "part id", "item id"], help: "Your number for the part. Other sheets name the part by it." },
      { key: "name", label: "Name", type: "text", also: ["description", "part name", "item description", "part description"], help: "What it is. Left empty, the part number is used." },
      { key: "unit", label: "Unit", type: "text", also: ["uom", "unit of measure", "stock unit"], help: "each, lb, ft, gal." },
      { key: "unit_cost", label: "Unit cost", type: "money", also: ["cost", "standard cost", "average cost", "last cost"], help: "What one unit costs you." },
      { key: "reorder_at", label: "Reorder at", type: "number", also: ["reorder point", "min", "minimum", "min qty", "safety stock"], help: "Tell me when the count is this low." },
      { key: "manufacturer", label: "Manufacturer", type: "text", also: ["brand", "make", "mfr"], help: "Who makes it." },
      { key: "notes", label: "Notes", type: "text", also: ["comments"], help: "Anything else." },
    ],
  },
  {
    entity: "stock", label: "Stock on hand", also: ["stock", "on hand", "inventory", "inventory on hand", "stock on hand", "bin stock", "quantity on hand"], key: ["part_number", "location"],
    about: "What is on the shelf on cutover day: one row for each part in each place.",
    totals: [{ key: "qty", label: "Pieces", of: ["qty"] }, { key: "value", label: "Value", of: ["qty", "unit_cost"], money: true }],
    columns: [
      { key: "part_number", label: "Part number", type: "text", required: true, names: "parts", also: ["part", "part no", "item", "item number", "item no", "sku", "part id", "item id"], help: "The part, as the parts sheet writes it." },
      { key: "location", label: "Place", type: "text", also: ["location", "bin", "warehouse", "shelf", "bin location", "stock location"], help: "Where it is. Main / Rack A / Bin 3 makes the places inside each other." },
      { key: "qty", label: "Quantity", type: "number", required: true, also: ["qty", "on hand", "qty on hand", "quantity on hand", "count", "onhand"], help: "How many are there." },
      { key: "unit_cost", label: "Unit cost", type: "money", also: ["cost", "average cost", "standard cost", "unit value"], help: "What one unit is valued at. The total has to match the old system's inventory value." },
    ],
  },
  {
    entity: "customer-parts", label: "Customers' own parts here", also: ["customer parts", "customer material", "customer stock", "customer supplied material", "consigned", "customer owned"], key: ["receipt_number"],
    about: "Parts that belong to a customer and are in your shop to be worked on. They never count as your stock.",
    totals: [{ key: "qty", label: "Pieces", of: ["qty"] }],
    columns: [
      { key: "receipt_number", label: "Receipt number", type: "text", required: true, also: ["receipt", "receiver", "receiver number", "receiving number"], help: "The old system's receiver. Repeat it for each part number that came with it." },
      customer("Whose parts they are."),
      { key: "customer_po", label: "Customer PO", type: "text", also: ["po", "po number", "purchase order"], help: "The customer's PO they came in on." },
      { key: "received_on", label: "Received on", type: "date", also: ["date received", "receipt date", "received"], help: "The day they came in." },
      { key: "part_number", label: "Customer part number", type: "text", line: true, also: ["part number", "part", "part no", "item"], help: "The customer's own number for the part." },
      { key: "description", label: "Description", type: "text", required: true, line: true, also: ["part description", "part name"], help: "What the parts are." },
      { key: "qty", label: "Quantity still here", type: "number", required: true, line: true, also: ["qty", "quantity", "on hand", "qty here"], help: "How many are in the shop now." },
      { key: "location", label: "Place", type: "text", line: true, also: ["location", "bin", "shelf"], help: "Where they are." },
      { key: "service", label: "Work to do", type: "text", line: true, also: ["service", "process", "operation"], help: "What you are doing to them." },
      { key: "unit_price", label: "Price per piece", type: "money", line: true, also: ["price", "unit price"], help: "What you charge for the work on one piece." },
    ],
  },
  {
    entity: "open-orders", label: "Open sales orders", also: ["open orders", "orders", "sales orders", "order lines", "open sales orders", "backlog"], key: ["order_number"],
    about: "Orders not yet shipped in full. Repeat the order number for each line.",
    totals: [{ key: "qty", label: "Pieces", of: ["qty"] }, { key: "amount", label: "Amount", of: ["qty", "unit_price"], money: true }],
    columns: [
      { key: "order_number", label: "Order number", type: "text", required: true, also: ["order", "order no", "so", "so number", "sales order", "sales order number"], help: "Your order number. It stays the order's number." },
      customer("Who ordered."),
      { key: "customer_po", label: "Customer PO", type: "text", also: ["po", "po number", "purchase order"], help: "Their PO number." },
      { key: "order_date", label: "Order date", type: "date", also: ["date", "ordered", "date ordered"], help: "The day it was ordered." },
      { key: "due_date", label: "Due date", type: "date", also: ["due", "promise date", "ship by", "required date"], help: "The day it is promised." },
      ...partLines,
      { key: "unit_price", label: "Unit price", type: "money", line: true, also: ["price", "price each", "sell price"], help: "The price of one." },
    ],
  },
  {
    entity: "open-jobs", label: "Open jobs", also: ["jobs", "open jobs", "work orders", "job list", "wip"], key: ["job_number"],
    about: "Jobs on the floor or waiting to start.",
    totals: [{ key: "qty", label: "Pieces", of: ["qty"] }],
    columns: [
      { key: "job_number", label: "Job number", type: "text", required: true, also: ["job", "job no", "work order", "wo", "work order number", "traveler"], help: "Your job number. It stays the job's number." },
      { key: "customer", label: "Customer number", type: "text", names: "customers", also: ["customer", "customer id", "customer no"], help: "Who the job is for; empty for stock." },
      { key: "order_number", label: "Order number", type: "text", names: "open-orders", also: ["order", "sales order", "so"], help: "The open order it fills, if any." },
      { key: "due_date", label: "Due date", type: "date", also: ["due", "promise date"], help: "The day it is promised." },
      { key: "part_number", label: "Part number", type: "text", also: ["part", "part no", "item"], help: "What is being made or worked on." },
      { key: "description", label: "Description", type: "text", also: ["job description", "part description"], help: "What the job is." },
      { key: "qty", label: "Quantity", type: "number", required: true, also: ["qty", "job qty", "quantity open"], help: "How many are left to make." },
      { key: "operation", label: "Operation it is at", type: "text", also: ["operation", "current operation", "work center", "step"], help: "Where it is on its routing." },
    ],
  },
  {
    entity: "receivables", label: "Open invoices to customers", also: ["ar", "open ar", "receivables", "accounts receivable", "ar aging", "open invoices"], key: ["invoice_number"],
    about: "Every invoice a customer still owes on. The balances must add up to the receivables account.",
    totals: [{ key: "balance", label: "Still owed to you", of: ["balance"], money: true }],
    columns: [
      { key: "invoice_number", label: "Invoice number", type: "text", required: true, also: ["invoice", "invoice no", "document number", "document"], help: "The invoice's number." },
      customer("Who owes it."),
      { key: "invoice_date", label: "Invoice date", type: "date", required: true, also: ["date", "document date"], help: "The day it was sent." },
      { key: "due_date", label: "Due date", type: "date", also: ["due"], help: "The day it is due." },
      { key: "amount", label: "Invoice amount", type: "money", also: ["amount", "original amount", "total", "invoice total"], help: "The whole invoice." },
      { key: "balance", label: "Balance", type: "money", required: true, also: ["open balance", "amount due", "balance due", "open amount"], help: "What is still owed. A credit is a minus." },
    ],
  },
  {
    entity: "payables", label: "Open bills from vendors", also: ["ap", "open ap", "payables", "accounts payable", "ap aging", "open bills"], key: ["vendor", "bill_number"],
    about: "Every bill you still owe on. The balances must add up to the payables account.",
    totals: [{ key: "balance", label: "Still owed by you", of: ["balance"], money: true }],
    columns: [
      { key: "vendor", label: "Vendor number", type: "text", required: true, names: "vendors", also: ["vendor", "vendor id", "vendor no", "supplier", "supplier id"], help: "Who you owe." },
      { key: "bill_number", label: "Bill number", type: "text", required: true, also: ["bill", "invoice", "invoice number", "vendor invoice", "document number"], help: "The vendor's invoice number." },
      { key: "bill_date", label: "Bill date", type: "date", required: true, also: ["date", "invoice date", "document date"], help: "The day of the bill." },
      { key: "due_date", label: "Due date", type: "date", also: ["due"], help: "The day it is due." },
      { key: "amount", label: "Bill amount", type: "money", also: ["amount", "original amount", "total"], help: "The whole bill." },
      { key: "balance", label: "Balance", type: "money", required: true, also: ["open balance", "amount due", "balance due", "open amount"], help: "What you still owe. A credit is a minus." },
    ],
  },
];

export const cutoverTemplate = (entity: CutoverEntity): CutoverTemplate => CUTOVER_TEMPLATES.find((t) => t.entity === entity)!;

export interface CutoverRecord {
  /** The old system's id for it. */
  external_id: string;
  /** The record it became before, or a fresh id to make it under. A loader makes
   *  it when no such record exists and changes it when one does, so a load whose
   *  answer was lost is asked again and never makes a second one. */
  record_id: string;
  values: CutoverValues;
  /** The last values loaded for it, or null the first time. A loader writes only
   *  what differs, so what a person changed since stays. */
  before: CutoverValues | null;
  /** The rows of a record that has several. */
  lines: CutoverValues[];
  lines_before: CutoverValues[] | null;
  /** Records this one names, by column key: the customer, the part, the place. */
  refs: Readonly<Record<string, string>>;
  /** For each line, the records it names. */
  line_refs: ReadonlyArray<Readonly<Record<string, string>>>;
}

export interface CutoverLoader {
  /** The kind of record it makes; the loader is there where the kind is. */
  kind: string;
  /** Answers the id of the record. Throws an ActionRefusal, in words, for a
   *  record it will not take. */
  load(ctx: { orgId: string; userId: string | null; source: string }, record: CutoverRecord): Promise<{ record_id: string }>;
  /** Of these records, the ones still there. */
  present(orgId: string, ids: readonly string[]): Promise<Set<string>>;
  /** The template's totals, summed from the records themselves. */
  totals(orgId: string, ids: readonly string[]): Promise<Record<string, number>>;
}

// On globalThis: each module's bundle can carry its own copy of this file.
const KEY = Symbol.for("cobblr.cutover-loaders");
const loaders = (): Map<CutoverEntity, CutoverLoader> => ((globalThis as Record<symbol, unknown>)[KEY] ??= new Map()) as Map<CutoverEntity, CutoverLoader>;

export function registerCutoverLoader(entity: CutoverEntity, loader: CutoverLoader): void {
  loaders().set(entity, loader);
}

export const cutoverLoader = (entity: CutoverEntity): CutoverLoader | undefined => loaders().get(entity);

/** What a load has to write: the values that differ from the last load. */
export function cutoverChanges(now: CutoverValues, before: CutoverValues | null): CutoverValues {
  return Object.fromEntries(Object.entries(now).filter(([k, v]) => !before || (before[k] ?? null) !== v));
}

// ── a record's lines, when a newer file comes over an older load ──────────

/** One file line as text, the same however its columns are ordered. A loader
 *  keeps it beside the row it made from the line: a row without one was added
 *  by a person, and no file touches it. */
export const fileLineStamp = (l: CutoverValues): string => JSON.stringify(Object.fromEntries(Object.keys(l).sort().map((k) => [k, l[k] ?? null])));

export interface PairedLines {
  /** Rows the file still has: `was` is the file line each was last loaded from,
   *  `at` the line it is now. Only what differs between the two is written. */
  keep: Array<{ id: string; was: CutoverValues; at: number }>;
  /** Lines of the file with no row yet. */
  add: number[];
  /** Rows that came from the file and have left it. */
  remove: string[];
}

export function pairFileLines(rows: ReadonlyArray<{ id: string; stamp: string }>, lines: readonly CutoverValues[], before: readonly CutoverValues[] | null): PairedLines {
  const left = rows.map((r) => ({ id: r.id, stamp: r.stamp, was: JSON.parse(r.stamp) as CutoverValues }));
  const open = new Set(lines.map((_, i) => i));
  const keep: PairedLines["keep"] = [];
  const pass = (same: (row: (typeof left)[number], line: CutoverValues) => boolean) => {
    for (const i of [...open]) {
      const n = left.findIndex((row) => same(row, lines[i]!));
      if (n < 0) continue;
      keep.push({ id: left[n]!.id, was: left[n]!.was, at: i });
      left.splice(n, 1);
      open.delete(i);
    }
  };
  const said = (v: CutoverValues, k: string) => String(v[k] ?? "").trim().toLowerCase();
  pass((row, l) => row.stamp === fileLineStamp(l));
  const settled = keep.map((k) => fileLineStamp(lines[k.at]!));
  pass((row, l) => said(row.was, "part_number") === said(l, "part_number") && said(row.was, "description") === said(l, "description"));
  pass((row, l) => !!said(l, "part_number") && said(row.was, "part_number") === said(l, "part_number"));
  // A line the last file also had, with no row now: a person removed it, and it stays removed.
  const had = (before ?? []).map(fileLineStamp);
  for (const stamp of settled) { const n = had.indexOf(stamp); if (n >= 0) had.splice(n, 1); }
  const add = [...open].filter((i) => { const n = had.indexOf(fileLineStamp(lines[i]!)); if (n >= 0) had.splice(n, 1); return n < 0; });
  return { keep, add, remove: left.map((r) => r.id) };
}
