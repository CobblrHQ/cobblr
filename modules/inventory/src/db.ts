// Kysely table types for the inventory module's tenant-side
// tables. Mirrors migrations/0001_init.sql.
//
// The platform's withTenant middleware sets req.tenant on the
// request before our handlers run. Rather than play TypeScript
// module-augmentation games (the api workspace has its own
// augmentation; merging conflicts), we read tenant via the
// helpers below — they cast at the boundary so handlers stay
// type-safe.

import type { Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";
import { requestInstance } from "@cobblr/platform-contract/request-instance";

export interface InventoryCategoriesTable {
  id: Generated<string>;
  name: string;
  slug: string;
  color: string | null;
  parent_id: string | null;
  instance: Generated<string>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type PartState = "active" | "draft" | "needs_review";

export interface InventoryPartsTable {
  stock_revision: Generated<number>;
  id: Generated<string>;
  name: string;
  description: string | null;
  category_id: string | null;
  location_id: string | null;
  // Numeric columns come back from pg as strings by default — we
  // coerce when we need arithmetic; otherwise pass through as-is.
  qty: Generated<string>;
  unit: Generated<string>;
  cost: string | null;
  min_qty: string | null;
  manufacturer: string | null;
  supplier_url: string | null;
  image_path: string | null;
  notes: string | null;
  state: Generated<PartState>;
  metadata: Generated<Record<string, unknown>>;
  instance: Generated<string>;
  // HomeBox parity fields (migration 0004).
  asset_id: Generated<number>;
  serial_number: string | null;
  model_number: string | null;
  assigned_to: string | null;
  // Assorted contents (migration 0008). approximate_qty's PRESENCE is what
  // marks a record as an estimate rather than a count.
  approximate_qty: string | null;
  estimated_at: Date | null;
  warranty_expires: string | null;
  lifetime_warranty: Generated<boolean>;
  warranty_details: string | null;
  insured: Generated<boolean>;
  archived: Generated<boolean>;
  /** Whose it is, when it is not ours (migration 0035): a customer's parts,
   *  here to be worked on. owner_name set = theirs, and it holds no cost. */
  owner_kind: Generated<string | null>;
  owner_id: Generated<string | null>;
  owner_name: Generated<string | null>;
  owner_ref: Generated<string | null>;
  // Measured values read off the record (migration 0013, measure-readings.ts):
  // null until first read. measures_key is generated and not listed.
  measures: Generated<Array<{ field: string; value: number; unit: string | null }> | null>;
  measures_for: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** Columns the parts list resolver filters NATIVELY (`where col = value`).
 *
 *  Everything not listed here is treated as a metadata key and compiled to
 *  `metadata ->> key = value` (the D8 dialect). That fallback is right for a
 *  custom field and silently WRONG for a real column: `metadata ->> 'x'` is null
 *  for every row when `x` lives in its own column, so the filter matches nothing
 *  and reports it as "no such entity" rather than as an error.
 *
 *  That shipped: this set held only category_id/location_id/state, so a scan rule
 *  resolving on `serial_number` (a real column since migration 0004) could never
 *  match a part. Hence the rule: this set is EVERY column except `metadata`
 *  itself, and `lint:part-filter-cols` fails the build if a column is added to
 *  the table without landing here.
 */
export const PART_FILTER_COLS = new Set([
  "stock_revision",
  "id",
  "name",
  "description",
  "category_id",
  "location_id",
  "qty",
  "unit",
  "cost",
  "min_qty",
  "manufacturer",
  "supplier_url",
  "image_path",
  "notes",
  "state",
  "instance",
  "asset_id",
  "serial_number",
  "model_number",
  "assigned_to",
  "approximate_qty",
  "estimated_at",
  "warranty_expires",
  "lifetime_warranty",
  "warranty_details",
  "insured",
  "archived",
  "owner_kind",
  "owner_id",
  "owner_name",
  "owner_ref",
  "created_at",
  "updated_at",
]);

/** Native columns compared case-INSENSITIVELY (`lower(col) = lower(value)`).
 *
 *  These carry identifiers that get physically marked on an object and read back
 *  by a machine: a scanner reports whatever the keyboard layout gives it, so the
 *  same lasered mark can arrive as "wx-42" or "WX-42". Exact equality makes a
 *  part resolvable or not depending on which scanner read it.
 *
 *  Migration 0004 already indexes `lower(serial_number)`, which an `=` comparison
 *  cannot use anyway — so this also makes that index live. */
export const PART_CI_FILTER_COLS = new Set(["serial_number", "model_number", "assigned_to"]);

export type AllocationStatus = "reserved" | "consumed" | "released";

export interface InventoryAllocationsTable {
  context: Generated<Record<string, unknown>>;
  id: Generated<string>;
  part_id: string;
  qty: string;
  status: Generated<AllocationStatus>;
  target_module: string;
  target_entity_type: string;
  target_entity_id: string;
  reason: string | null;
  /** The target's own name for the line this serves (a pattern's
   *  requirement); null for the whole target. */
  target_line: Generated<string | null>;
  reserved_at: Generated<Date>;
  consumed_at: Date | null;
  released_at: Date | null;
  instance: Generated<string>;
}

/** Append-only consumption ledger — one row per stock change with a source, so
 *  a consumable shows WHAT drew it down and HOW MUCH (the spool's print history).
 *  delta is signed: negative = consumed, positive = restocked. */
export interface InventoryConsumptionTable {
  operation_key: Generated<string | null>;
  unit: Generated<string | null>;
  id: Generated<string>;
  part_id: string;
  delta: string;
  reason: string | null;
  source_kind: string | null;
  source_id: string | null;
  /** Null for an ordinary move; "correction" for a count set to what is
   *  there (a recount), which is not consumption (0011). */
  kind: string | null;
  /** The line takes back an earlier move (an Undo), never a count (0032). */
  takes_back: Generated<boolean>;
  /** Who did it, when a person did (null for a wire, a sync, a job). */
  by_user: string | null;
  at: Generated<Date>;
}

export interface InventoryStockStorageTable {
  part_id: string;
  state: import("./stock-storage.js").StockStorage;
  revision: Generated<number>;
  updated_at: Generated<Date>;
}
export interface InventoryPackageReceiptsTable {
  receipt_key: string;
  label_hash: string;
  part_id: string;
  type_id: string;
  quantity: number;
  received_at: Generated<Date>;
}

/** One "what's still here?" run (stocktake.ts). The id lists are what it
 *  touched, so its Undo puts back exactly those and nothing a later edit made. */
export interface InventoryStocktakesTable {
  id: Generated<string>;
  scope: import("./stocktake.js").StocktakeScope;
  scope_label: string;
  kept: Generated<Array<{ id: string; kind: string; title: string }>>;
  gone: Generated<Array<{ id: string; kind: string; title: string }>>;
  counted: Generated<Array<{ id: string; kind: string; title: string; before: number; after: number }>>;
  created_by: string | null;
  created_at: Generated<Date>;
  undone_at: Date | null;
  undone_by: string | null;
}

export interface InventoryRecountsTable {
  id: Generated<string>;
  scope: import("./recount.js").RecountScope;
  scope_label: string;
  status: Generated<"open" | "applied" | "undone" | "abandoned">;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  truth: Generated<boolean>;
  applied: import("./recount-reconcile.js").RecountApplied | null;
  applied_at: Date | null;
  applied_by: string | null;
  undone_at: Date | null;
  undone_by: string | null;
}

export interface InventoryRecountScansTable {
  id: Generated<string>;
  recount_id: string;
  record_id: string | null;
  like_id: string | null;
  /** The type it reads as, in the collection's parent (Filament Types). */
  like_type_id: Generated<string | null>;
  matched_by: "picked" | "barcode" | "label" | "new";
  title: string;
  barcode: string | null;
  attributes: Generated<Record<string, string>>;
  place_id: string | null;
  amount: string | null;
  scanned_by: string | null;
  created_at: Generated<Date>;
}

export interface InventoryDB {
  inventory_create_receipts: { source: string; fields: unknown; part_id: string };
  inventory_stock_operations: {
    operation_id: string;
    part_id: string;
    created_at: Generated<Date>;
  };
  inventory_recounts: InventoryRecountsTable;
  inventory_recount_scans: InventoryRecountScansTable;
  inventory_stocktakes: InventoryStocktakesTable;
  inventory_paste_storage: { part_id: string; state: import("./paste-lifecycle.js").PasteClock; revision: Generated<number>; updated_at: Generated<Date> };
  inventory_stock: { part_id: string; config: import("./stock-shapes.js").StockConfig; shape: Generated<import("./stock-shapes.js").StockShape>; used: Generated<string>; revision: Generated<number>; updated_at: Generated<Date> };
  inventory_stock_uses: { id: Generated<string>; part_id: string; source: string; verdict: "good" | "scrap" | "recount"; amount: string; unit: string; remaining: string; by_user: string | null; at: Generated<Date> };
  inventory_stock_loaded: { station: string; slot: Generated<string>; part_id: string; by_user: string; loaded_at: Generated<Date> };
  inventory_stock_storage: InventoryStockStorageTable;
  inventory_package_receipts: InventoryPackageReceiptsTable;
  inventory_sheet_area: { part_id: string; revision: Generated<number>; state: Generated<import("./sheet-area.js").SheetState>; updated_at: Generated<Date> };
  inventory_categories: InventoryCategoriesTable;
  inventory_parts: InventoryPartsTable;
  inventory_allocations: InventoryAllocationsTable;
  inventory_consumption: InventoryConsumptionTable;
}

/** Re-exported from the contract so this module cannot fall behind the
 *  vocabulary. It already had: this line used to omit "editor". */
export type OrgRole = OrgRoleName;

export interface TenantContext {
  org: { id: string; name: string; slug: string };
  role: OrgRole;
}

interface RequestWithTenant {
  tenant?: {
    org: { id: string; name: string; slug: string };
    role: OrgRole;
    db: unknown;
  };
  session?: { id: string; email: string; display_name: string };
}

export function tenantDb(req: Request): Kysely<InventoryDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("inventory route called without tenant context");
  return t.db as Kysely<InventoryDB>;
}

export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("inventory route called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(req: Request): { id: string; email: string; display_name: string } {
  const s = (req as unknown as RequestWithTenant).session;
  if (!s) throw new Error("inventory route called without session");
  return s;
}

/** The instance this request is scoped to. Set by the platform's
 *  resolveInstance middleware on /instances/:name/items routes; absent
 *  on legacy /modules/inventory/parts requests, where it falls back to
 *  "inventory" — matching the DB column default, so legacy rows and the
 *  default instance line up with zero behaviour change. Every parts
 *  query filters on this; every insert stamps it. */
export function instanceOf(req: Request): string {
  return requestInstance(req, "inventory");
}

/** The entity kind a part is addressed as, which is what its pairings target:
 *  `<instance>:item` for a named instance, `inventory:part` for the default.
 *  Get this wrong and a pairing count is silently 0, so every route derives it
 *  here rather than spelling it out. Mirrors the UI's rule (ui/context.tsx). */
export function partKindOf(req: Request): string {
  const instance = instanceOf(req);
  return instance === "inventory" ? "inventory:part" : `${instance}:item`;
}

/** The instance's default quantity unit (a "yarn" instance tracks skeins),
 *  from the config blob resolveInstance stamps on the request. Null on
 *  legacy /modules routes or when the instance sets none — callers fall
 *  back to "each". */
export function instanceQtyUnit(req: Request): string | null {
  const cfg = (req as unknown as { instanceConfig?: Record<string, unknown> }).instanceConfig;
  const unit = cfg?.qty_unit;
  return typeof unit === "string" && unit.trim() ? unit : null;
}
