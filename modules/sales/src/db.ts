// Tenant-side DB types for sales. Kysely-friendly. Numeric columns come back
// from pg as strings; coerce when doing math.

import type { Generated, ColumnType, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";
import { requestInstance } from "@cobblr/platform-contract/request-instance";

export type SalesOrderStatus =
  | "draft"
  | "confirmed"
  | "fulfilled"
  | "shipped"
  | "closed"
  | "cancelled";

export interface SalesCustomersTable {
  id: Generated<string>;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  metadata: ColumnType<Record<string, unknown>, Record<string, unknown> | undefined, Record<string, unknown> | undefined>;
  instance: Generated<string>;
  /** How the customer pays, in their words: "Net 30". */
  payment_terms: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  tax_status: ColumnType<"taxable" | "exempt" | "resale" | "foreign", string | undefined, string | undefined>;
  tax_exempt_number: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** Money; the database hands back text. */
  credit_limit: ColumnType<string | null, number | null | undefined, number | null | undefined>;
  required_specs: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  certificate_template: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Copies of one customer folded into one, with the way back. */
export interface SalesCustomerMergesTable {
  id: Generated<string>;
  instance: string;
  kept_id: string;
  dropped_ids: string[];
  receipt: ColumnType<CustomerMergeReceipt, string, never>;
  created_by: string | null;
  created_at: Generated<Date>;
  undone_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
}
export interface CustomerMergeReceipt {
  /** Each merged customer's row as it was, with what hung on it. */
  dropped: Array<{ row: Record<string, unknown> & { id: string }; orders: string[]; contacts: Array<{ id: string; is_primary: boolean }>; addresses: Array<{ id: string; is_default: boolean }>; notes: string[] }>;
  /** What the kept customer was given: before, and as written. */
  filled: Record<string, { before: unknown; after: unknown }>;
  /** Rows made so an email, phone or address of a merged one is not lost. */
  made: { contacts: string[]; addresses: string[] };
}

export interface SalesCustomerContactsTable {
  id: Generated<string>;
  customer_id: string;
  name: string;
  role: string | null;
  email: string | null;
  phone: string | null;
  is_primary: Generated<boolean>;
  notes: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SalesCustomerAddressesTable {
  id: Generated<string>;
  customer_id: string;
  kind: Generated<"billing" | "shipping" | "other">;
  label: string | null;
  address: string;
  is_default: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type CustomerNoteKind = "note" | "call" | "visit" | "complaint";
export interface SalesCustomerNotesTable {
  id: Generated<string>;
  customer_id: string;
  kind: Generated<CustomerNoteKind>;
  body: string;
  author_id: string | null;
  author_name: string | null;
  follow_up_on: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  follow_up_done_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  follow_up_reminded_for: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  created_at: Generated<Date>;
}

export interface SalesOrdersTable {
  id: Generated<string>;
  customer_id: string | null;
  customer_name: string | null;
  order_number: string | null;
  status: SalesOrderStatus;
  paid: Generated<boolean>;
  paid_at: ColumnType<Date | null, undefined, undefined>;
  /** When the order began holding its lines' stock, or null (#8838). */
  held_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  /** The day the hold lets go, or null for no end. */
  hold_until: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  auto_closed_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  auto_close_undone: Generated<boolean>;
  order_date: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** When the customer wants it (0009). */
  due_date: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  /** The due date the last reminder was about, and which it was ("soon" | "late"). */
  due_reminded_for: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  due_reminded_state: ColumnType<string | null, string | null | undefined, string | null | undefined>;
  fulfilled_at: ColumnType<Date | null, string | null | undefined, string | null | undefined>;
  carrier: string | null;
  tracking_number: string | null;
  shipped_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null | undefined>;
  shipping_address: string | null;
  source_name: string | null;
  source_ref: string | null;
  source_url: string | null;
  notes: string | null;
  metadata: ColumnType<Record<string, unknown>, Record<string, unknown> | undefined, Record<string, unknown> | undefined>;
  instance: Generated<string>;
  /** Where a sent parcel is, as core-shipments last said, for "Follow parcels
   *  I send". Null until the sweep first asks. */
  shipment_state: string | null;
  shipment_checked_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  shipment_next_poll_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  delivered_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SalesSettingsTable {
  key: string;
  value: ColumnType<Record<string, unknown>, string, string>;
  updated_at: Generated<Date>;
}

export interface SalesOrderItemsTable {
  id: Generated<string>;
  order_id: string;
  part_id: string | null;
  description: string | null;
  qty: ColumnType<string, number, number>;
  /** How many of this line have left stock so far; the rest is still owed. */
  qty_fulfilled: ColumnType<string, string | undefined, string | undefined>;
  /** How many of the fulfilled quantity the customer has sent back (#8790); never more than was fulfilled. */
  qty_returned: ColumnType<string, string | undefined, string | undefined>;
  unit_price: ColumnType<string | null, number | null | undefined, number | null | undefined>;
  metadata: ColumnType<Record<string, unknown>, Record<string, unknown> | undefined, Record<string, unknown> | undefined>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** A customer's return and/or the refund for it (#8790). */
export interface SalesReturnsTable {
  invoice_line_index: Generated<number | null>;
  id: Generated<string>;
  order_id: string;
  line_id: string | null;
  qty: ColumnType<string | null, number | null | undefined, number | null | undefined>;
  /** How many actually went back on the shelf (a line with no part puts none). */
  restocked: ColumnType<string, number | undefined, number | undefined>;
  refund_amount: ColumnType<string | null, number | null | undefined, number | null | undefined>;
  reason: string | null;
  created_by: string | null;
  created_at: Generated<Date>;
}

/** Stock a draft order holds for its customer, per line (#8838). */
export interface SalesHoldsTable {
  id: Generated<string>;
  order_id: string;
  line_id: string;
  part_id: string;
  qty: ColumnType<string, number, number>;
  created_at: Generated<Date>;
}

/** One payment on an order (#8838). */
export interface SalesPaymentsTable {
  id: Generated<string>;
  order_id: string;
  amount: ColumnType<string, number, number>;
  method: string;
  paid_on: ColumnType<string, string | undefined, string | undefined>;
  created_by: string | null;
  /** Recorded when the invoice's tax was owed with the lines. False on a payment from before that. */
  tax_counted: boolean;
  created_at: Generated<Date>;
}

export type SalesHistoryKind = "status" | "stock" | "shipped" | "email" | "work_order" | "line" | "delivered" | "return" | "payment" | "hold" | "invoice";

export interface SalesOrderHistoryTable {
  id: Generated<string>;
  order_id: string;
  kind: SalesHistoryKind;
  from_status: string | null;
  to_status: string | null;
  detail: ColumnType<Record<string, unknown>, string | undefined, string | undefined>;
  by_user: string | null;
  created_at: Generated<Date>;
}

/** One box of an order (#9505): its tracking and carrier are optional until a person has them. */
export interface SalesOrderParcelsTable {
  id: Generated<string>;
  order_id: string;
  tracking_number: string | null;
  carrier: string | null;
  shipped_at: ColumnType<Date, Date | string | undefined, Date | string | undefined>;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  /** Where this box is, as core-shipments last said (#9556). */
  shipment_state: string | null;
  shipment_checked_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  shipment_next_poll_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
  delivered_at: ColumnType<Date | null, Date | null | undefined, Date | null | undefined>;
}

export interface SalesOrderParcelLinesTable {
  parcel_id: string;
  item_id: string;
  qty: ColumnType<string, number, number>;
}

export interface SalesOrderDocumentsTable {
  id: Generated<string>;
  order_id: string;
  instance: string;
  kind: "quote" | "invoice";
  number: string;
  revision: Generated<string>;
  snapshot: ColumnType<import("./invoice.js").SalesDocument, string, string>;
  created_at: Generated<Date>;
}

/** A stock move asked for and not yet written on the line: saved before inventory is asked (stock-draw.ts). */
export interface SalesStockDrawsTable {
  moved_qty: Generated<string | null>;
  unit_cost: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: ColumnType<Date, never, never>;
  id: string;
  order_id: string;
  line_id: string;
  part_id: string;
  qty_before: string;
  /** The amount, always positive; `kind` says which way it goes. */
  qty: string;
  completed: boolean;
  /** draw and reinstate take stock; cancel and return put it back; unreturn takes a return's restock back out (0020). */
  kind: Generated<"draw" | "cancel" | "reinstate" | "return" | "unreturn">;
  /** What a return or an un-return needs to finish itself. */
  ask: Generated<Record<string, unknown>>;
}

/** An order whose money changed and has not been told yet (0039). */
export interface SalesMoneyOutboxTable {
  order_id: string;
  seq: Generated<string>;
  told_seq: Generated<string>;
  completed: ColumnType<string[], never, unknown>;
  attempts: Generated<number>;
  last_error: string | null;
  next_attempt_at: Generated<Date>;
}

export interface SalesDB {
  sales_money_outbox: SalesMoneyOutboxTable;
  sales_follow_up_deliveries: { id: Generated<string>; note_id: string; customer_id: string; user_id: string; batch: string; reminder_day: string; message: string; delivered: Generated<boolean> };
  sales_stock_draws: SalesStockDrawsTable;
  sales_order_documents: SalesOrderDocumentsTable;
  sales_document_counters: { instance: string; kind: "quote" | "invoice"; last_number: number };
  sales_customers: SalesCustomersTable;
  sales_customer_merges: SalesCustomerMergesTable;
  sales_customer_contacts: SalesCustomerContactsTable;
  sales_customer_addresses: SalesCustomerAddressesTable;
  sales_customer_notes: SalesCustomerNotesTable;
  sales_orders: SalesOrdersTable;
  sales_order_items: SalesOrderItemsTable;
  sales_returns: SalesReturnsTable;
  sales_payments: SalesPaymentsTable;
  sales_holds: SalesHoldsTable;
  sales_order_history: SalesOrderHistoryTable;
  sales_order_parcels: SalesOrderParcelsTable;
  sales_order_parcel_lines: SalesOrderParcelLinesTable;
  sales_settings: SalesSettingsTable;
}

/** Re-exported from the contract so this module cannot fall behind the
 *  vocabulary. It already had: this line used to omit "editor". */
export type OrgRole = OrgRoleName;

export interface TenantContext {
  org: { id: string; name: string; slug: string };
  role: OrgRole;
}

interface RequestWithTenant {
  tenant?: { org: { id: string; name: string; slug: string }; role: OrgRole; db: unknown };
  session?: { id: string; email: string; display_name: string; ai_door?: string | null };
}

export function tenantDb(req: Request): Kysely<SalesDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("sales route called without tenant context");
  return t.db as Kysely<SalesDB>;
}

export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("sales route called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(req: Request): { id: string; email: string; display_name: string; ai_door?: string | null } | null {
  return (req as unknown as RequestWithTenant).session ?? null;
}

/** Instance scope for the request; falls back to the "sales" default column. */
export function instanceOf(req: Request): string {
  return requestInstance(req, "sales");
}
