// Kysely types for accounting. Columns match the migrations (snake_case).
// numeric columns come back as strings from pg; read them through amount().

import type { ColumnType, Generated, Kysely, Transaction } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export const ACCOUNT_TYPES = ["asset", "liability", "equity", "income", "expense"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

/** The accounts the platform posts to by itself, found by role, never by name. */
export type AccountRole =
  | "bank" | "receivable" | "inventory_asset" | "wip" | "payable" | "received_not_billed" | "sales_tax"
  | "opening" | "retained" | "sales_income" | "sales_returns" | "cogs" | "materials" | "exchange" | "price_difference" | "applied" | "scrap";

export interface SettingsTable {
  id: Generated<number>;
  books: Generated<"cobblr" | "elsewhere">;
  last_entry_no: Generated<number>;
  /** Nothing another module reports from before this day is posted. */
  starts_on: Generated<string>;
  last_credit_no: Generated<number>;
  updated_at: Generated<Date>;
}
export interface AccountsTable {
  id: Generated<string>;
  number: string;
  name: string;
  type: AccountType;
  parent_id: string | null;
  role: AccountRole | null;
  archived: Generated<boolean>;
  notes: string | null;
  metadata: Generated<unknown>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}
export type PeriodStatus = "open" | "closed" | "locked";
export interface PeriodsTable {
  id: Generated<string>;
  name: string;
  starts_on: string;
  ends_on: string;
  status: Generated<PeriodStatus>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}
export interface EntriesTable {
  id: Generated<string>;
  number: number;
  entry_date: string;
  memo: Generated<string>;
  kind: Generated<string>;
  currency: string;
  home_currency: string;
  fx_rate: Generated<string>;
  source_kind: string | null;
  source_id: string | null;
  source_key: string | null;
  reverses_id: string | null;
  line_count: number;
  created_by: string | null;
  created_at: Generated<Date>;
}
export interface LinesTable {
  id: Generated<string>;
  entry_id: string;
  position: number;
  account_id: string;
  debit: Generated<string>;
  credit: Generated<string>;
  home_debit: Generated<string>;
  home_credit: Generated<string>;
  memo: string | null;
}

export type Side = "receivable" | "payable";
export type ItemKind = "invoice" | "bill" | "credit" | "payment" | "refund";
export interface ItemsTable {
  id: Generated<string>;
  side: Side;
  kind: ItemKind;
  /** Generated: an invoice, a bill or a refund is owed; a credit or a payment settles. */
  owed: ColumnType<boolean, never, never>;
  number: Generated<string>;
  party_key: string;
  party_id: string | null;
  party_name: string;
  party_address: string | null;
  item_date: string;
  due_on: string | null;
  currency: string;
  fx_rate: Generated<string>;
  subtotal: string;
  tax: Generated<string>;
  total: string;
  home_total: string;
  memo: Generated<string>;
  method: string | null;
  order_ref: string | null;
  source_kind: string | null;
  source_id: string | null;
  source_key: string | null;
  entry_id: string;
  void_entry_id: string | null;
  voided_on: string | null;
  created_by: string | null;
  created_at: Generated<Date>;
}
export interface ApplicationsTable {
  id: Generated<string>;
  owed_id: string;
  settles_id: string;
  amount: string;
  home_owed: string;
  home_settles: string;
  applied_on: string;
  undone_on: string | null;
  entry_id: string | null;
  created_by: string | null;
  created_at: Generated<Date>;
}

export interface ReceiptsTable {
  id: string;
  order_ref: string;
  line_ref: string;
  order_number: string | null;
  party_id: string | null;
  party_name: string;
  description: Generated<string>;
  qty: string;
  amount: string | null;
  currency: string;
  fx_rate: string | null;
  received_on: string;
  returned_qty: Generated<string>;
  returned_amount: Generated<string>;
  entry_id: string | null;
  posting_note: Generated<string | null>;
  gone_on: string | null;
  created_at: Generated<Date>;
}
export interface BillLinesTable {
  id: Generated<string>;
  item_id: string;
  position: number;
  account_id: string | null;
  description: Generated<string>;
  qty: string | null;
  amount: string;
  receipt_id: string | null;
  cleared: Generated<string>;
}
export interface BanksTable {
  id: Generated<string>;
  account_id: string;
  bank_name: string;
  routing: string;
  account_sealed: string;
  account_last4: string;
  shop_address: string | null;
  next_check_no: Generated<number>;
  ach_company_id: string | null;
  check_layout: ColumnType<Record<string, unknown>, unknown, unknown>;
  positive_pay: ColumnType<Record<string, unknown>, unknown, unknown>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}
export interface PayeesTable {
  party_key: string;
  name: string;
  address: string | null;
  routing: string | null;
  account_sealed: string | null;
  account_last4: string | null;
  account_type: "checking" | "savings" | null;
  updated_at: Generated<Date>;
}
export interface PaymentRunsTable {
  ach_cancelled: Generated<boolean>;
  ach_sealed: Generated<string | null>;
  id: Generated<string>;
  number: ColumnType<number, never, never>;
  bank_id: string;
  run_date: string;
  method: "check" | "ach";
  created_by: string | null;
  created_at: Generated<Date>;
}
export interface ChecksTable {
  id: Generated<string>;
  bank_id: string;
  number: number;
  item_id: string;
  payee: string;
  amount: string;
  check_date: string;
  status: Generated<"issued" | "void">;
  voided_on: string | null;
  void_reason: string | null;
  replaces_id: string | null;
  printed_at: Date | null;
  created_by: string | null;
  created_at: Generated<Date>;
}

export interface JobsTable {
  id: string;
  number: string;
  customer: string | null;
  status: "open" | "closed" | "cancelled";
  rev: ColumnType<string, number, number>;
  updated_at: Generated<Date>;
}
export interface AccountingDB {
  accounting_event_inbox: { id: string; sequence: Generated<string>; event: string; payload: unknown; received_at: Generated<Date>; last_error: string | null };
  accounting_receipt_returns: { return_id: string; receipt_id: string; revision: number; active: boolean; qty: string; amount: string; entry_id: string | null };
  accounting_payment_requests: { id: string; input: string; result: string };
  accounting_jobs: JobsTable;
  accounting_receipts: ReceiptsTable;
  accounting_bill_lines: BillLinesTable;
  accounting_banks: BanksTable;
  accounting_payees: PayeesTable;
  accounting_payment_runs: PaymentRunsTable;
  accounting_run_payments: { run_id: string; item_id: string };
  accounting_checks: ChecksTable;
  accounting_items: ItemsTable;
  accounting_applications: ApplicationsTable;
  accounting_settings: SettingsTable;
  accounting_accounts: AccountsTable;
  accounting_periods: PeriodsTable;
  accounting_entries: EntriesTable;
  accounting_lines: LinesTable;
}
export type Db = Kysely<AccountingDB>;
export type Trx = Transaction<AccountingDB>;

export const amount = (v: string | number | null | undefined): number => Number(v ?? 0);

export type OrgRole = OrgRoleName;
export interface TenantContext {
  org: { id: string; name: string; slug: string };
  role: OrgRole;
}
interface RequestWithTenant {
  tenant?: { org: { id: string; name: string; slug: string }; role: OrgRole; db: unknown };
  session?: { id: string; email: string; display_name: string };
}
export function tenantDb(req: Request): Db {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("accounting route called without tenant context");
  return t.db as Db;
}
export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("accounting route called without tenant context");
  return { org: t.org, role: t.role };
}
export function sessionUser(req: Request): { id: string; email: string; display_name: string } | null {
  return (req as unknown as RequestWithTenant).session ?? null;
}
