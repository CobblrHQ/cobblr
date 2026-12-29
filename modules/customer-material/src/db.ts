// Tenant-side tables of customer-material (migrations/0001_init.sql). Numeric
// columns come back from pg as strings; counts.ts does the arithmetic.

import type { ColumnType, Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";
import type { PackingList } from "./packing-list.js";

export type Condition = "good" | "damaged" | "mixed";
export type MoveKind = "processed" | "scrapped" | "short" | "returned" | "consumed";
type Numeric = ColumnType<string, number | string, number | string>;
type NumericDefault = ColumnType<string, number | string | undefined, number | string>;
type Day = ColumnType<string, string, string>;

export interface ReceiptsTable {
  id: Generated<string>;
  receipt_number: string;
  customer_kind: string | null;
  customer_id: string | null;
  customer_name: string;
  customer_po: string | null;
  packing_slip: string | null;
  received_on: Day;
  condition: Generated<Condition>;
  notes: string | null;
  metadata: ColumnType<Record<string, unknown>, Record<string, unknown> | undefined, Record<string, unknown>>;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface LinesTable {
  id: Generated<string>;
  receipt_id: string;
  position: Generated<number>;
  part_number: string | null;
  description: string;
  unit: Generated<string>;
  qty_expected: ColumnType<string | null, number | null | undefined, number | null>;
  qty_received: Numeric;
  qty_damaged: NumericDefault;
  damage_note: string | null;
  qty_processed: NumericDefault;
  qty_scrapped: NumericDefault;
  qty_short: NumericDefault;
  qty_consumed: NumericDefault;
  qty_returned: NumericDefault;
  qty_returned_unprocessed: NumericDefault;
  qty_invoiced: NumericDefault;
  location_id: string | null;
  stock_part_id: string | null;
  job_kind: string | null;
  job_id: string | null;
  job_label: string | null;
  operation: string | null;
  service: string | null;
  unit_price: ColumnType<string | null, number | null | undefined, number | null>;
  price_basis: Generated<"piece" | "lot">;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface MovesTable {
  id: Generated<string>;
  line_id: string;
  kind: MoveKind;
  qty: Numeric;
  qty_unprocessed: NumericDefault;
  reason: string | null;
  operation: string | null;
  return_id: string | null;
  report_key: string | null;
  stock_done: Generated<boolean>;
  stock_source_id: ColumnType<string | null, string | null | undefined, string | null>;
  undone_at: Date | null;
  by_user: string | null;
  at: Generated<Date>;
}

export interface ReturnsTable {
  id: Generated<string>;
  receipt_id: string;
  return_number: string;
  carrier: string | null;
  tracking_number: string | null;
  returned_on: Day;
  notes: string | null;
  packing_list: ColumnType<PackingList, string, string>;
  created_by: string | null;
  created_at: Generated<Date>;
}

export interface InvoicesTable {
  id: Generated<string>;
  receipt_id: string;
  lines: ColumnType<Array<{ line_id: string; qty: number }>, string, string>;
  sales_order_id: string | null;
  created_by: string | null;
  created_at: Generated<Date>;
}

export interface CustomerMaterialDB {
  customer_material_stock_deletions: { stock_part_id: string; receipt_id: string };
  customer_material_import_operations: {
    id: Generated<string>; receipt_id: string; line_id: string; stock_part_id: string | null;
    delta: Numeric; patch: ColumnType<Record<string, unknown>, string, string>; stamp: string;
  };
  customer_material_receipts: ReceiptsTable;
  customer_material_lines: LinesTable;
  customer_material_moves: MovesTable;
  customer_material_returns: ReturnsTable;
  customer_material_invoices: InvoicesTable;
}
export type Db = Kysely<CustomerMaterialDB>;

interface TenantRequest {
  tenant?: { org: { id: string; name: string; slug: string }; role: OrgRoleName; db: unknown };
  session?: { id: string };
}

export function tenantDb(req: Request): Db {
  const t = (req as unknown as TenantRequest).tenant;
  if (!t) throw new Error("customer-material route called without tenant context");
  return t.db as Db;
}
export function tenantContext(req: Request): { org: { id: string; name: string; slug: string }; role: OrgRoleName } {
  const t = (req as unknown as TenantRequest).tenant;
  if (!t) throw new Error("customer-material route called without tenant context");
  return { org: t.org, role: t.role };
}
export const userIdOf = (req: Request): string | null => (req as unknown as TenantRequest).session?.id ?? null;
