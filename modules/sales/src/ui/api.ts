// Thin fetch wrapper for the sales REST surface + a generic part lookup (for
// line items). Routes mount at /api/v1/orgs/:slug/modules/sales/...

import type { CustomerChoice } from "@cobblr/platform-contract/customer-choice";
import type { IntakeSetting } from "../intake.js";
import type { LineAvailability } from "../availability.js";
import { describeUnreadableBody, noteWorkspaceWrite, waitingCreates, workspaceFetch, uploadJson, type Edit } from "@cobblr/platform-web";

export const orderWriteKey = (id: string) => ["sales-order-write", id] as const;

export type SalesOrderStatus = "draft" | "confirmed" | "fulfilled" | "shipped" | "closed" | "cancelled";

export interface Customer {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  metadata?: Record<string, unknown>;
  payment_terms?: string | null;
  tax_status?: "taxable" | "exempt" | "resale" | "foreign";
  tax_exempt_number?: string | null;
  credit_limit?: number | null;
  required_specs?: string | null;
  certificate_template?: string | null;
  created_at: string;
}
export interface CustomerContact { id: string; name: string; role: string | null; email: string | null; phone: string | null; is_primary: boolean; notes: string | null }
export interface CustomerAddress { id: string; kind: "billing" | "shipping" | "other"; label: string | null; address: string; is_default: boolean }
export type CustomerNoteKind = "note" | "call" | "visit" | "complaint";
export interface CustomerNote { id: string; kind: CustomerNoteKind; body: string; author_name: string | null; created_at: string; follow_up_on: string | null; follow_up_done_at: string | null }
export interface CustomerOrderRow { id: string; order_number: string | null; status: SalesOrderStatus; order_date: string | null; due_date: string | null; total: number; owed: number; currency: string; late: boolean }
export interface CustomerRelationship {
  customer: Customer;
  contacts: CustomerContact[];
  addresses: CustomerAddress[];
  notes: CustomerNote[];
  follow_ups: Array<CustomerNote & { overdue: boolean }>;
  complaints: CustomerNote[];
  open_orders: CustomerOrderRow[];
  recent_orders: CustomerOrderRow[];
  documents: Array<{ id: string; order_id: string; order_number: string | null; kind: "quote" | "invoice"; number: string; created_at: string }>;
  shipments: Array<{ order_id: string; order_number: string | null; carrier: string | null; tracking_number: string | null; shipped_at: string | null }>;
  jobs: Array<{ id: string; title: string; number: string | null; status: string | null; due_date: string | null; detail_url: string | null }>;
  owed_by_currency: Array<{ currency: string; owed: number }>;
  /** Absent when the server could not work it out; the page then says nothing about what they owe. */
  standing?: { made_not_invoiced?: number; on_order?: number; credit_used?: number; at_limit?: boolean; means?: string; owed: number; currency: string; credit_limit: number | null; over_credit: boolean; over_by: number | null };
  order_count: number;
}
/** A part the server left out (an older server, a module that is off, an answer that is not a customer's page) reads as nothing: the page shows what it has. */
export function readRelationship(id: string, raw: Partial<CustomerRelationship>): CustomerRelationship {
  return {
    ...raw,
    customer: raw.customer ?? ({ id } as Customer), contacts: raw.contacts ?? [], addresses: raw.addresses ?? [], notes: raw.notes ?? [], follow_ups: raw.follow_ups ?? [],
    complaints: raw.complaints ?? [], open_orders: raw.open_orders ?? [], recent_orders: raw.recent_orders ?? [], documents: raw.documents ?? [], shipments: raw.shipments ?? [],
    jobs: raw.jobs ?? [], owed_by_currency: raw.owed_by_currency ?? [], order_count: raw.order_count ?? 0,
  };
}
export interface CustomerSummary extends Customer {
  order_count: number;
}

export interface SalesOrder {
  id: string;
  /** The first line's words and how many more, on a list of orders. */
  what?: string | null;
  /** Said when confirming this order left its customer over their credit limit. */
  credit_warning?: string | null;
  /** Said on a quote: confirming it would put its customer over their credit limit. */
  credit_notice?: string | null;
  customer_id: string | null;
  customer_name: string | null;
  order_number: string | null;
  status: SalesOrderStatus;
  paid: boolean;
  paid_at?: string | null;
  /** When the order began holding its stock, and the day the hold lets go (#8838). */
  held_at?: string | null;
  hold_until?: string | null;
  auto_closed_at?: string | null;
  auto_close_undone?: boolean;
  order_date: string | null;
  /** When the customer wants it. */
  due_date?: string | null;
  fulfilled_at: string | null;
  carrier: string | null;
  tracking_number: string | null;
  shipped_at: string | null;
  /** When the carrier said the parcel was delivered ("Follow parcels I send"). */
  delivered_at?: string | null;
  shipping_address: string | null;
  source_name?: string | null;
  source_ref?: string | null;
  source_url?: string | null;
  notes: string | null;
  /** A bundle's custom fields on the order, by field name. */
  metadata?: Record<string, unknown>;
  created_at: string;
  /** The list row's own figures (returns.ts orderMoney), so a card can say its amount. */
  total?: number;
  currency?: string;
  net_total?: number;
  refund_due?: number;
  owed?: number;
  /** Lines with no usable amount; the figures above leave them out. */
  impossible_lines?: number;
}

export interface SalesOrderItem {
  metadata?: Record<string, unknown>;
  id: string;
  order_id: string;
  part_id: string | null;
  description: string | null;
  qty: string;
  /** How many have left stock so far. */
  qty_fulfilled: string;
  /** How many of the fulfilled quantity came back (#8790). */
  qty_returned?: string;
  /** How many of the fulfilled quantity are in a parcel (#9505); the rest reads "taken from stock". */
  qty_in_parcels?: number;
  unit_price: string | null;
}

/** A work order made for this order (a planned build in Builds). */
export interface WorkOrderView {
  id: string;
  build_id: string;
  build_name: string;
  output_part_id: string | null;
  qty: number;
  made: number;
  status: string;
  /** The Make started for it in digifab, when there is one. */
  make_id?: string | null;
}

/** One return and/or refund recorded on an order. */
export interface SalesReturnView {
  id: string;
  line_id: string | null;
  qty: string | null;
  restocked: string;
  refund_amount: string | null;
  reason: string | null;
  created_at: string;
}

/** The one answer to "how much?" for an order (returns.ts orderMoney). */
export interface OrderMoneyView {
  currency: string;
  subtotal?: number;
  tax_rate?: number;
  tax?: number;
  gross: number;
  returned_value: number;
  refunded: number;
  paid_amount: number;
  tax_taken_as_paid?: number;
  kept: number;
  refund_due: number;
  net_total: number;
  net_tax?: number;
  owed: number;
  state: "paid" | "part" | "unpaid";
  impossible_lines: number;
}

/** One payment recorded on an order (#8838). */
export interface SalesPaymentView {
  id: string;
  amount: string;
  method: string;
  paid_on: string;
  created_at: string;
}

/** One order that still owes the shop something (#8838). */
export interface OwedOrderView {
  id: string;
  order_number: string | null;
  customer_name: string | null;
  order_date: string | null;
  status: string;
  currency: string;
  owed: number;
  state: "paid" | "part" | "unpaid";
  impossible_lines: number;
}
export interface OwedView {
  by_currency: Array<{ currency: string; owed: number; orders: number; impossible_lines: number }>;
  items: OwedOrderView[];
}

export interface MoneySummaryView {
  currency: string;
  orders: number;
  cancelled: number;
  /** Before tax. */
  sold: number;
  tax: number;
  received: number;
  refunded: number;
  refund_due: number;
  owed: number;
  impossible_lines: number;
}

/** One box an order went out in (#9505). */
export interface SalesParcelView {
  id: string;
  tracking_number: string | null;
  carrier: string | null;
  shipped_at: string;
  shipment_state?: string | null;
  delivered_at?: string | null;
  lines: Array<{ item_id: string; description: string | null; qty: number }>;
}

export interface SalesOrderDetail extends SalesOrder {
  items: SalesOrderItem[];
  parcels?: SalesParcelView[];
  return_invoice_choices?: Array<{ return_id: string; message: string; candidates: Array<{ index: number; description: string; price: number | null }> }>;
  returns?: SalesReturnView[];
  payments?: SalesPaymentView[];
  money?: OrderMoneyView;
  total: number;
  /** Lines with no price; the total covers only the priced ones. */
  unpriced_lines?: number;
  other_currency_totals?: Record<string, number>;
  work_orders?: WorkOrderView[];
  availability?: LineAvailability[];
}

export interface PartOption {
  id: string;
  /** The kind it lives under: inventory's own or a named collection's. */
  kind?: string;
  title: string;
  subtitle?: string;
  /** The collection it is in, shown so two of the same name can be told apart. */
  collection?: string;
  /** The unit its count is kept in ("each", "m"): how much a line may ask for. */
  unit?: string | null;
}

/** A way on from a refused fulfilment: make the missing parts, or ship what
 *  is on hand now. */
export type FulfilDoor =
  | { kind: "make"; label: string; part_id: string; qty: number; href: string | null; line_id: string }
  | { kind: "ship_available"; label: string; qty: number }
  | { kind: "add_build"; label: string; href: string };

export interface ShipLookup {
  url: string;
  via: string;
  isCarrier: boolean;
}

/** What Ship will send the customer, and whether it can be emailed. */
export interface ShipPreview {
  notice: { to: string | null; subject: string; text: string };
  email: { available: boolean; from: string | null; reason: string | null };
  carrier: string | null;
  lookup: ShipLookup | null;
}

export interface ShipResult {
  order: SalesOrder;
  /** False when this went out as a parcel and the order is still open (#9505). */
  shipped?: boolean;
  parcel_id?: string | null;
  carrier: string | null;
  tracking_number: string | null;
  lookup: ShipLookup | null;
  notice: { to: string | null; subject: string; text: string };
  email: { asked: false } | { asked: true; sent: true; to: string; status: "sent" | "skipped" } | { asked: true; sent: false; reason: string };
}

export interface HistoryRow {
  id: string;
  kind: "status" | "stock" | "shipped" | "email" | "work_order" | "line" | "delivered" | "return" | "payment" | "hold" | "invoice";
  from_status: string | null;
  to_status: string | null;
  detail: Record<string, unknown>;
  by_user: string | null;
  by_name: string | null;
  created_at: string;
}

/** A list route's answer: this page, and how many there are in all. */
export interface SameName { name: string; customers: Array<CustomerChoice & { order_count: number }> }
export interface Paged<T> {
  items: T[];
  total: number | null;
  complete: boolean;
}

/** "Follow parcels I send": whether it is on, whose connection it uses, and
 *  why the last round stopped short, if it did. */
export interface FollowParcels {
  close_delivered_orders: boolean;
  on: boolean;
  by: string | null;
  paused_until: string | null;
  paused_reason: "busy" | "quota_exhausted" | "not_connected" | "no_driver" | null;
  following?: number;
}

export type OrderSort = "newest" | "oldest" | "customer" | "number";

/** What a cancel did, and all an Undo needs to take it back. */
export interface CancelAnswer {
  ok: true;
  from: SalesOrderStatus;
  restocked: Array<{ line_id: string; part_id: string; qty: number }>;
}

export class SalesApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    /** What a refusal offers instead, when it offers anything. */
    public doors: FulfilDoor[] = [],
    /** The platform's blocked-action sheet already offers the remedy (an app
     *  to turn on, a permission to ask for), so this page adds no dialog. */
    public remedied = false,
    /** What the refusal asks about: the customers of one name, the lines that came out short. */
    public details: unknown = null,
  ) {
    super(message);
  }
}

export interface IntakeView { setting: IntakeSetting | null; connections: Array<{ id: string; label: string }> }

export class SalesApi {
  get workspace() { return this.slug; }
  async orderEmailAddress() { return this.parse<{ order_address: string | null; order_name?: string | null }>(await workspaceFetch(`/api/v1/orgs/${this.slug}/receipt-address`, { headers: this.headers() })); }
  /** Mail the person their orders address, from it, so their mail client learns "Cobblr Orders" (#5462). */
  async emailMyOrderAddress() { return this.parse<{ sent: boolean; to: string; name: string }>(await workspaceFetch(`/api/v1/orgs/${this.slug}/receipt-address/email-me`, { method: "POST", headers: this.headers(true), body: JSON.stringify({ which: "orders" }) })); }
  intake() { return this.req<IntakeView>("GET", "/intake"); }
  setIntake(config: { on: boolean; connection: string; mapping: Record<string, string> }) { return this.req<IntakeSetting>("PUT", "/intake", config); }
  checkIntake() { return this.req<IntakeSetting | null>("POST", "/intake/check", {}); }
  setAsideIntakeOrder(key: string) { return this.req<{ result: { ok: boolean; error?: string; summary?: string }; undo: unknown }>("POST", "/intake/held/set-aside", { key }); }
  constructor(private readonly slug: string, readonly getToken: () => string | null) {}

  private headers(json = false): Record<string, string> {
    const h: Record<string, string> = {};
    if (json) h["Content-Type"] = "application/json";
    const token = this.getToken();
    if (token) h["Authorization"] = `Bearer ${token}`;
    return h;
  }

  private async parse<T>(res: Response): Promise<T> {
    if (res.status === 204) return undefined as T;
    let parsed: unknown;
    // TEXT first: res.json() CONSUMES the body, so once it throws the one
    // thing that says what went wrong is gone. See describeUnreadableBody.
    const raw = await res.text();
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new SalesApiError(res.status, "non_json", describeUnreadableBody(res.status, raw));
    }
    if (!res.ok) {
      const body = parsed as { error?: { code?: string; message?: string; blocked?: unknown; details?: unknown }; doors?: FulfilDoor[] };
      const e = body.error;
      throw new SalesApiError(res.status, e?.code ?? "error", e?.message ?? `Request failed (${res.status})`, Array.isArray(body.doors) ? body.doors : [], !!e?.blocked, e?.details ?? null);
    }
    return parsed as T;
  }

  private async req<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    const url = `/api/v1/orgs/${this.slug}/modules/sales${path}`;
    const res = await workspaceFetch(url, {
      method,
      headers: { ...this.headers(body !== undefined), ...(extra ?? {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const out = await this.parse<T>(res);
    if (method.toUpperCase() !== "GET") noteWorkspaceWrite(url, res);
    return out;
  }

  documents(id: string) { return this.req<DocumentList>("GET", `/orders/${id}/documents`); }
  prepareDocument(id: string, input: import("../documents.js").PrepareDocumentInput) { return this.req<{ document: DocumentRow; reused: boolean }>("POST", `/orders/${id}/documents`, input); }
  sendDocument(id: string, kind: "quote" | "invoice", version: string, to: string) { return this.req<{ ok: true; to: string; status: "sent" | "skipped" }>("POST", `/orders/${id}/documents/send`, { kind, version, to }); }
  async documentPdf(id: string, kind: "quote" | "invoice") {
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/sales/orders/${id}/documents/${kind}/pdf`, { headers: this.headers() });
    if (!res.ok) { await this.parse(res); throw new Error("The PDF could not be downloaded."); }
    return res.blob();
  }
  uploadLogo(file: File) {
    const form = new FormData(); form.append("file", file);
    return uploadJson<{ id: string }>(`/api/v1/orgs/${this.slug}/modules/core-files/files`, form, { token: this.getToken(), file });
  }

  // orders
  /** One page of orders and how many match. */
  listOrders(f: { q?: string; status?: SalesOrderStatus | ""; sort?: OrderSort; month?: string; offset?: number; limit?: number } = {}) {
    const qs = new URLSearchParams();
    if (f.month) qs.set("month", f.month);
    if (f.q) qs.set("q", f.q);
    if (f.status) qs.set("status", f.status);
    if (f.sort) qs.set("sort", f.sort);
    qs.set("offset", String(f.offset ?? 0));
    qs.set("limit", String(f.limit ?? 50));
    return this.req<Paged<SalesOrder>>("GET", `/orders?${qs}`);
  }
  /** What the orders that match came to (#8786): sold, received, refunded, owed, refund due, per currency, and how many lines the accountant's file will leave out (#9322). */
  ordersSummary(f: { q?: string; status?: SalesOrderStatus | ""; month?: string } = {}) {
    const qs = new URLSearchParams();
    if (f.q) qs.set("q", f.q);
    if (f.status) qs.set("status", f.status);
    if (f.month) qs.set("month", f.month);
    return this.req<{ month: string | null; orders: number; by_currency: MoneySummaryView[]; not_counted_in_file: number }>("GET", `/orders/summary?${qs}`);
  }
  /** The accountant's file for the same orders (#8787). */
  async accountingCsv(f: { q?: string; status?: SalesOrderStatus | ""; month?: string } = {}) {
    const qs = new URLSearchParams();
    if (f.q) qs.set("q", f.q);
    if (f.status) qs.set("status", f.status);
    if (f.month) qs.set("month", f.month);
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/sales/orders/accounting.csv?${qs}`, { headers: this.headers() });
    if (!res.ok) { await this.parse(res); throw new Error("The file could not be downloaded."); }
    return res.blob();
  }
  report(kind: ReportKind, by?: "month" | "week") { return this.req<ReportView>("GET", `/reports/${kind}${by === "week" ? "?by=week" : ""}`); }
  async reportCsv(kind: ReportKind, by?: "month" | "week") {
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/sales/reports/${kind}.csv${by === "week" ? "?by=week" : ""}`, { headers: this.headers() });
    if (!res.ok) { await this.parse(res); throw new Error("The file could not be downloaded."); }
    return res.blob();
  }
  getOrder(id: string) { return this.req<SalesOrderDetail>("GET", `/orders/${id}`); }
  createOrder(body: Partial<SalesOrder> & { new_customer?: boolean }) { return this.req<SalesOrder>("POST", "/orders", body); }
  /** `edit` from editOf: only what changed, and what it was when the form opened (#7925). */
  updateOrder(id: string, edit: Edit<SalesOrder>) { return this.req<SalesOrder>("PATCH", `/orders/${id}`, edit.body, edit.headers); }
  deleteOrder(id: string) { return this.req<void>("DELETE", `/orders/${id}`); }
  fulfillOrder(id: string, ship: "all" | "available" = "all") {
    return this.req<{ order: SalesOrder; credit_warning?: string | null; decremented: Array<{ part_id: string; qty: number }>; complete: boolean }>("POST", `/orders/${id}/fulfill`, { ship });
  }
  shipPreview(id: string, trackingNumber: string) {
    return this.req<ShipPreview>("GET", `/orders/${id}/ship-preview?tracking_number=${encodeURIComponent(trackingNumber)}`);
  }
  shipOrder(id: string, body: { tracking_number: string | null; carrier: string | null; email_customer: boolean }) {
    return this.req<ShipResult>("POST", `/orders/${id}/ship`, body);
  }
  addParcel(orderId: string, body: { tracking_number?: string | null; carrier?: string | null; email_customer?: boolean }) {
    return this.req<{ parcel_id: string; shipped: boolean; created: boolean }>("POST", `/orders/${orderId}/parcels`, body);
  }
  setParcelTracking(orderId: string, parcelId: string, trackingNumber: string) {
    return this.req<{ tracking_number: string }>("PATCH", `/orders/${orderId}/parcels/${parcelId}`, { tracking_number: trackingNumber });
  }
  startWork(orderId: string) {
    return this.req<{ ok: boolean; receipt?: string; summary?: string; error?: string; items?: Array<{ planned_id?: string; reused?: boolean }> }>("POST", `/orders/${orderId}/start-work`, {});
  }
  undoStartWork(orderId: string, receipt: string) {
    return this.req<{ ok: boolean; summary?: string; error?: string }>("POST", `/orders/${orderId}/undo-start-work`, { receipt });
  }
  makeLine(orderId: string, lineId: string, qty: number) {
    return this.req<{ ok: true; plannedId: string; buildName: string; qty: number; reused: boolean; makeId: string | null }>("POST", `/orders/${orderId}/items/${lineId}/make`, { qty });
  }
  orderHistory(id: string) { return this.req<{ items: HistoryRow[] }>("GET", `/orders/${id}/history`); }
  addItem(orderId: string, body: { part_id?: string | null; description?: string | null; qty: number; unit_price?: number | null; metadata?: Record<string, unknown> }) {
    return this.req<SalesOrderItem>("POST", `/orders/${orderId}/items`, body);
  }
  /** Lines added to this order that are still waiting for a connection. */
  waitingLines(orderId: string) {
    const token = this.getToken();
    return waitingCreates(`/api/v1/orgs/${this.slug}/modules/sales/orders/${orderId}/items`, token ? `Bearer ${token}` : null)
      .flatMap((w) => (typeof w.body === "object" && w.body !== null ? [w.body as { description?: string | null; qty: number; unit_price?: number | null; part_id?: string | null; metadata?: Record<string, unknown> }] : []));
  }
  removeItem(orderId: string, itemId: string) { return this.req<void>("DELETE", `/orders/${orderId}/items/${itemId}`); }
  updateItem(orderId: string, itemId: string, edit: Edit<{ qty?: number; unit_price?: number | null; description?: string | null }>) {
    return this.req<SalesOrderItem>("PATCH", `/orders/${orderId}/items/${itemId}`, edit.body, edit.headers);
  }
  /** Cancel; a shipped order answers 409 ask_returned until returned is given. */
  cancelOrder(orderId: string, returned?: boolean) {
    return this.req<CancelAnswer>("POST", `/orders/${orderId}/cancel`, returned === undefined ? {} : { returned });
  }
  /** A customer's return and/or refund; refused with a sentence when it is more than was fulfilled or paid. */
  recordReturn(orderId: string, body: { line_id?: string; qty?: number; refund_amount?: number; reason?: string }) {
    return this.req<{ ok: true; return_id: string; restocked: number; refunded: number; refund_due: number }>("POST", `/orders/${orderId}/returns`, body);
  }
  /** Hold a draft order's stock for its customer; refused with a sentence when stock does not cover it. */
  holdOrder(orderId: string, body: { until?: string }) {
    return this.req<{ ok: true; held: number; until: string | null; held_at: string; previous: { until: string | null } | null }>("POST", `/orders/${orderId}/hold`, body);
  }
  /** The Undo of one hold: only that hold, while the order still has it; refused with why otherwise. */
  undoHold(orderId: string, held: { held_at: string; previous: { until: string | null } | null }) {
    return this.req<{ ok: true }>("POST", `/orders/${orderId}/hold/undo`, { held_at: held.held_at, previous: held.previous });
  }
  releaseHold(orderId: string) {
    return this.req<{ ok: true; released: number }>("DELETE", `/orders/${orderId}/hold`);
  }
  owed() { return this.req<OwedView>("GET", "/orders/owed"); }
  /** A payment received; refused with a sentence when it is more than is owed. */
  recordPayment(orderId: string, body: { amount: number; method?: string; paid_on?: string }) {
    return this.req<{ ok: true; payment_id: string }>("POST", `/orders/${orderId}/payments`, body);
  }
  undoPayment(orderId: string, paymentId: string) {
    return this.req<{ ok: true }>("DELETE", `/orders/${orderId}/payments/${paymentId}`);
  }
  chooseReturnInvoiceLine(orderId: string, returnId: string, index: number) {
    return this.req<{ ok: true }>("POST", `/orders/${orderId}/returns/${returnId}/invoice-line`, { invoice_line_index: index });
  }
  undoReturn(orderId: string, returnId: string) {
    return this.req<{ ok: true }>("DELETE", `/orders/${orderId}/returns/${returnId}`);
  }
  reinstateOrder(orderId: string, undo: CancelAnswer) {
    return this.req<{ ok: true }>("POST", `/orders/${orderId}/reinstate`, { from: undo.from, restocked: undo.restocked });
  }

  // customers
  /** One page of customers and how many match. */
  listCustomers(f: { q?: string; offset?: number; limit?: number } = {}) {
    const qs = new URLSearchParams();
    if (f.q) qs.set("q", f.q);
    qs.set("offset", String(f.offset ?? 0));
    qs.set("limit", String(f.limit ?? 50));
    return this.req<Paged<CustomerSummary>>("GET", `/customers?${qs}`);
  }
  getCustomer(id: string) { return this.req<CustomerSummary>("GET", `/customers/${id}`); }
  createCustomer(body: Partial<Customer>) { return this.req<Customer>("POST", "/customers", body); }
  updateCustomer(id: string, edit: Edit<Customer>) { return this.req<Customer>("PATCH", `/customers/${id}`, edit.body, edit.headers); }
  /** The names more than one customer has. */
  sameNames() { return this.req<{ groups: SameName[]; total: number }>("GET", "/customers/same-name"); }
  mergeCustomers(keep: string, copies: string[]) { return this.req<{ merge_id: string; kept: { id: string; name: string }; summary: string }>("POST", `/customers/${keep}/merge`, { customer_ids: copies }); }
  undoMergeCustomers(keep: string, mergeId: string) { return this.req<{ restored: number }>("POST", `/customers/${keep}/merge/undo`, { merge_id: mergeId }); }
  deleteCustomer(id: string) { return this.req<void>("DELETE", `/customers/${id}`); }
  async relationship(id: string): Promise<CustomerRelationship> {
    return readRelationship(id, await this.req<Partial<CustomerRelationship>>("GET", `/customers/${id}/relationship`));
  }
  addContact(id: string, body: Partial<CustomerContact>) { return this.req<CustomerContact>("POST", `/customers/${id}/contacts`, body); }
  changeContact(id: string, contactId: string, body: Partial<CustomerContact>) { return this.req<CustomerContact>("PATCH", `/customers/${id}/contacts/${contactId}`, body); }
  removeContact(id: string, contactId: string) { return this.req<void>("DELETE", `/customers/${id}/contacts/${contactId}`); }
  addAddress(id: string, body: Partial<CustomerAddress>) { return this.req<CustomerAddress>("POST", `/customers/${id}/addresses`, body); }
  changeAddress(id: string, addressId: string, body: Partial<CustomerAddress>) { return this.req<CustomerAddress>("PATCH", `/customers/${id}/addresses/${addressId}`, body); }
  removeAddress(id: string, addressId: string) { return this.req<void>("DELETE", `/customers/${id}/addresses/${addressId}`); }
  addNote(id: string, body: { kind?: CustomerNoteKind; body: string; follow_up_on?: string | null }) { return this.req<CustomerNote>("POST", `/customers/${id}/notes`, body); }
  setFollowUpDone(id: string, noteId: string, done: boolean) { return this.req<CustomerNote>("PATCH", `/customers/${id}/notes/${noteId}`, { done }); }

  // following sent parcels
  setCloseDelivered(on: boolean) { return this.req<{ on: boolean }>("PUT", "/follow-parcels/close-delivered", { on }); }
  undoDeliveryClose(orderId: string) { return this.req<{ undone: boolean }>("POST", `/orders/${orderId}/undo-delivery-close`, {}); }
  followParcels() { return this.req<FollowParcels>("GET", "/follow-parcels"); }
  setFollowParcels(on: boolean) { return this.req<FollowParcels>("PUT", "/follow-parcels", { on }); }
  checkParcelsNow() { return this.req<{ asked: number; delivered: number; stopped: string | null }>("POST", "/follow-parcels/check"); }

  /** Generic kernel entity search — inventory parts for the line-item picker. */
  async searchParts(q: string): Promise<PartOption[]> {
    const url = `/api/v1/orgs/${this.slug}/modules/sales/stock?q=${encodeURIComponent(q)}`;
    const res = await workspaceFetch(url, { headers: this.headers() });
    const data = await this.parse<{ items: Array<{ id: string; kind: string; title: string; subtitle?: string; collection: string; unit?: string | null }> }>(res);
    return data.items.map((i) => ({ id: i.id, kind: i.kind, title: i.title, subtitle: i.subtitle, collection: i.collection, unit: i.unit ?? null }));
  }
}

export type ReportKind = "open-orders" | "late-orders" | "owed" | "on-time-delivery" | "margin";
export interface ReportView {
  kind: ReportKind; title: string; about: string; note: string | null;
  columns: Array<{ key: string; label: string; type: "text" | "date" | "number" | "money" | "percent" }>;
  rows: Array<Record<string, string | number | null>>;
  totals: Array<{ currency: string; figures: Record<string, number> }>;
}

export interface DocumentRow {
  id: string;
  kind: "quote" | "invoice";
  number: string;
  revision: string;
  snapshot: import("../invoice.js").SalesDocument;
  /** The PO on an issued invoice and the one now on its order, when they are not the same. */
  po_differs?: { invoice: string | null; order: string | null } | null;
  created_at: string;
}
export interface DocumentList {
  items: DocumentRow[];
  shop_name: string;
  email: { to: string | null; from: string | null; available: boolean; reason: string | null };
}
