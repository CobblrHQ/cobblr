// Kysely table types for builds. Column names match the migration (snake_case).
// Numeric columns come back from pg as strings; coerce when doing math.

import type { Generated, ColumnType, Kysely, Selectable } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface BuildsTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  output_part_id: string | null;
  output_qty: Generated<string>;
  notes: string | null;
  metadata: Generated<unknown>;
  /** The item revision this is the recipe of (0021). */
  item_revision_id: Generated<string | null>;
  same_recipe_as: Generated<string | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type RevisionStatus = "draft" | "in_review" | "approved" | "released" | "obsolete";
export type ChangeStatus = "requested" | "in_work" | "in_review" | "approved" | "released" | "declined";
export interface DesignLink {
  label: string;
  url: string;
}

export interface ItemRevisionsTable {
  id: Generated<string>;
  part_id: string;
  part_name: string;
  seq: number;
  rev: string;
  status: Generated<RevisionStatus>;
  effective_date: string | null;
  notes: string | null;
  links: ColumnType<DesignLink[], string | undefined, string>;
  change_id: string | null;
  created_by: string | null;
  released_at: Date | null;
  obsoleted_at: Date | null;
  metadata: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface DocumentCopy {
  from: string;
  to: string;
}

export interface ChangesTable {
  document_copies: ColumnType<DocumentCopy[], string | undefined, string>;
  id: Generated<string>;
  number: Generated<number>;
  title: string;
  reason: string | null;
  status: Generated<ChangeStatus>;
  effective_date: string | null;
  open_jobs: Generated<"finish" | "move">;
  stock_note: string | null;
  asked_person: string | null;
  requested_by: string | null;
  accepted_by: string | null;
  accepted_at: Date | null;
  submitted_by: string | null;
  submitted_at: Date | null;
  approved_by: string | null;
  approved_at: Date | null;
  decision_note: string | null;
  released_at: Date | null;
  metadata: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ChangeItemsTable {
  change_id: string;
  part_id: string;
  part_name: string;
  from_revision_id: string | null;
  to_revision_id: string | null;
  created_at: Generated<Date>;
}

export interface ComponentsTable {
  id: Generated<string>;
  build_id: string;
  // A line is EITHER a leaf inventory part OR a sub-assembly (another build).
  part_id: string | null;
  sub_assembly_build_id: string | null;
  quantity: Generated<string>;
  optional: Generated<boolean>;
  /** A sub-assembly line: take its output's stock first (true) or always make it (0012). */
  use_stock: Generated<boolean>;
  /** A part line: back to stock when a fabrication job is scrapped after it ran (0014). Default off: used up. */
  recoverable: Generated<boolean>;
  notes: string | null;
  created_at: Generated<Date>;
}

export interface RunsTable {
  planned_id: Generated<string | null>;
  id: Generated<string>;
  build_id: string;
  qty_built: Generated<string>;
  consumed: Generated<unknown>;
  built_by: string | null;
  built_at: Generated<Date>;
  /** Stamped by the database from the recipe (0021). */
  item_revision_id: Generated<string | null>;
  item_rev: Generated<string | null>;
  /** pending: asked for, nothing known taken. drawn: parts taken, output owed. done (0016). */
  status: Generated<"pending" | "drawn" | "done">;
  /** What the run asked for, so a restart can finish it (run-receipts.ts). */
  plan: unknown | null;
  output_operation_id: Generated<string>;
  output_note: string | null;
  /** A reversal names the run it takes back; that run names the reversal. */
  reverses_run_id: string | null;
  reversed_by_run_id: string | null;
  /** Which part of the run this reversal takes back: how many were finished before it. */
  reversal_seq: number | null;
}

/** A build whose cost the books have not heard yet (migration 0016). */
export interface CostOutboxTable {
  build_id: string;
  seq: Generated<string>;
  told_seq: Generated<string>;
  completed: ColumnType<string[], never, unknown>;
  attempts: Generated<number>;
  last_error: string | null;
  next_attempt_at: Generated<Date>;
}

export interface OperationsTable {
  cost_rate: ColumnType<import("./cost-rates.js").CostRate | null, unknown, unknown>;
  id: Generated<string>;
  build_id: string;
  seq: Generated<number>;
  name: string;
  description: string | null;
  status: Generated<string>;
  est_minutes: string | null;
  resource_module: string | null;
  resource_type: string | null;
  resource_id: string | null;
  notes: string | null;
  metadata: Generated<unknown>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  /** The job this operation belongs to; null for a step of the recipe's routing (0016). */
  planned_id: Generated<string | null>;
  source_operation_id: Generated<string | null>;
  setup_minutes: Generated<string | null>;
  work_centre: Generated<string | null>;
  required_skill: Generated<string | null>;
  state_reason: Generated<string | null>;
  blocked_by: Generated<string | null>;
  state_since: Generated<Date | null>;
}

export interface OpTimeTable {
  id: Generated<string>;
  operation_id: string;
  build_id: string;
  kind: Generated<string>;
  minutes: string;
  notes: string | null;
  logged_by: string | null;
  logged_at: Generated<Date>;
  planned_id: Generated<string | null>;
  worker_id: Generated<string | null>;
  worker_name: Generated<string | null>;
}

export interface OpQtyTable {
  id: Generated<string>;
  /** null for a count a judged print wrote: a print is not one of the build's
   *  hand operations (0007_yield_from_prints). */
  operation_id: string | null;
  build_id: string;
  kind: string;
  quantity: string;
  reason: string | null;
  logged_by: string | null;
  logged_at: Generated<Date>;
  /** The digifab job whose verdict wrote this count; one good and one scrap row
   *  per job at most (a unique index), so a re-delivered verdict counts once. */
  source_job_id: string | null;
  /** The shop-floor job this count belongs to; null for the recipe's own log (0016). */
  planned_id: Generated<string | null>;
  worker_id: Generated<string | null>;
  worker_name: Generated<string | null>;
  request_key: Generated<string | null>;
  voided_at: Generated<Date | null>;
  voided_by: Generated<string | null>;
}

export interface JobEventsTable {
  id: Generated<string>;
  planned_id: string;
  operation_id: string | null;
  kind: string;
  from_status: string | null;
  to_status: string | null;
  quantity: string | null;
  reason: string | null;
  user_id: string | null;
  worker_id: string | null;
  worker_name: string | null;
  at: Generated<Date>;
}

export interface OpClocksTable {
  id: Generated<string>;
  planned_id: string;
  operation_id: string;
  kind: Generated<string>;
  who: string;
  worker_id: string | null;
  worker_name: string | null;
  user_id: string | null;
  started_at: Generated<Date>;
  stopped_at: Date | null;
}

export interface FloorSettingsTable {
  markup_pct: Generated<string>;
  id: Generated<number>;
  allow_out_of_sequence: Generated<boolean>;
  over_report_pct: Generated<string>;
  scrap_limit_pct: string | null;
  updated_at: Generated<Date>;
}

export interface RunOutputsTable {
  id: Generated<string>;
  run_id: string;
  part_id: string | null;
  serial_code: string | null;
  quantity: Generated<string>;
  created_at: Generated<Date>;
}

export interface RunInputsTable {
  id: Generated<string>;
  run_id: string;
  part_id: string;
  lot_code: string | null;
  quantity: Generated<string>;
  created_at: Generated<Date>;
}

export interface PlannedTable {
  cost_on: Generated<string>;
  outside_cost: Generated<string>;
  launch_key: Generated<string | null>;
  launch_baseline: Generated<{ quantity: number; time: number; runs: number } | null>;
  launch_receipt: Generated<string | null>;
  assembly: Generated<import("./api/assembly-orders.js").AssemblyOrder | null>;
  id: Generated<string>;
  build_id: string;
  qty: Generated<string>;
  due_date: string | null;
  priority: Generated<number>;
  resource_label: string | null;
  status: Generated<string>;
  notes: string | null;
  /** The record this is made for (a sales order), when it is a work order. */
  source_kind: string | null;
  source_id: string | null;
  /** Stamped by the database from the recipe (0021). */
  item_revision_id: Generated<string | null>;
  item_rev: Generated<string | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  /** Set when it was released to the floor: from then on it is a job (0016). */
  job_no: Generated<string | null>;
  released_at: Generated<Date | null>;
  released_by: Generated<string | null>;
  parent_id: Generated<string | null>;
  split_at_operation_id: Generated<string | null>;
  /** The plan of the record it is made for, when the run is made to a revision's recipe instead (own-plan.ts). */
  asked_plan: Generated<import("./own-plan.js").AskedPlan | null>;
  metadata: Generated<Record<string, unknown>>;
  customer: Generated<string | null>;
  customer_po: Generated<string | null>;
  part_label: Generated<string | null>;
  spec: Generated<string | null>;
  closed_at: Generated<Date | null>;
  short_reason: Generated<string | null>;
}

export interface InspectionsTable {
  metadata: Generated<Record<string, unknown>>;
 id: Generated<string>; order_id: string; ordinal: number; revision: Generated<number>; status: "pass" | "fail";
 front_file_id: string; back_file_id: string; serial_code: string | null; defects: ColumnType<string[], string, string>; notes: string;
 history: ColumnType<Array<Record<string, unknown>>, string | undefined, string>; inspected_by: string | null; station_id: string | null; inspected_at: Generated<Date>;
}
/** One stop on one job (0026): in force until lifted_at is set or until_date passes. */
export interface StopsTable {
  id: Generated<string>;
  build_id: string;
  why: string;
  until_date: string | null;
  who_may_lift: Generated<"anyone" | "admin" | "stopper">;
  stopped_by: string | null;
  stopped_at: Generated<Date>;
  lifted_at: Date | null;
  lifted_by: string | null;
  lifted_note: string | null;
  created_at: Generated<Date>;
}

export interface BuildsDB {
  builds_work_centre_rates: { id: Generated<string>; work_centre: string; effective_on: string; labour_rate: string; machine_rate: string; setup_rate: string | null; created_at: Generated<Date> };
  builds_stops: StopsTable;
  builds_inspections: InspectionsTable;
  builds_builds: BuildsTable;
  builds_components: ComponentsTable;
  builds_runs: RunsTable;
  builds_cost_outbox: CostOutboxTable;
  builds_operations: OperationsTable;
  builds_op_time: OpTimeTable;
  builds_op_qty: OpQtyTable;
  builds_run_outputs: RunOutputsTable;
  builds_run_inputs: RunInputsTable;
  builds_planned: PlannedTable;
  builds_job_events: JobEventsTable;
  builds_op_clocks: OpClocksTable;
  builds_floor_settings: FloorSettingsTable;
  builds_item_revisions: ItemRevisionsTable;
  builds_changes: ChangesTable;
  builds_change_items: ChangeItemsTable;
}

export type ItemRevision = Selectable<ItemRevisionsTable>;
export type Change = Selectable<ChangesTable>;

/** Re-exported from the contract so this module cannot fall behind the
 *  vocabulary. It already had: this line used to omit "editor". */
export type OrgRole = OrgRoleName;

export interface TenantContext {
  org: { id: string; name: string; slug: string };
  role: OrgRole;
}

interface RequestWithTenant {
  tenant?: { org: { id: string; name: string; slug: string }; role: OrgRole; db: unknown };
  session?: { id: string; email: string; display_name: string };
}

export function tenantDb(req: Request): Kysely<BuildsDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("builds route called without tenant context");
  return t.db as Kysely<BuildsDB>;
}

export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("builds route called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(req: Request): { id: string; email: string; display_name: string } | null {
  return (req as unknown as RequestWithTenant).session ?? null;
}
