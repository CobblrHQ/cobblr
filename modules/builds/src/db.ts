// Kysely table types for builds. Column names match the migration (snake_case).
// Numeric columns come back from pg as strings; coerce when doing math.

import type { Generated, ColumnType, Kysely } from "kysely";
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
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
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
  id: Generated<string>;
  build_id: string;
  qty_built: Generated<string>;
  consumed: Generated<unknown>;
  built_by: string | null;
  built_at: Generated<Date>;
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

export interface OperationsTable {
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
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface InspectionsTable {
  metadata: Generated<Record<string, unknown>>;
 id: Generated<string>; order_id: string; ordinal: number; revision: Generated<number>; status: "pass" | "fail";
 front_file_id: string; back_file_id: string; serial_code: string | null; defects: ColumnType<string[], string, string>; notes: string;
 history: ColumnType<Array<Record<string, unknown>>, string | undefined, string>; inspected_by: string | null; station_id: string | null; inspected_at: Generated<Date>;
}
export interface BuildsDB {
  builds_inspections: InspectionsTable;
  builds_builds: BuildsTable;
  builds_components: ComponentsTable;
  builds_runs: RunsTable;
  builds_operations: OperationsTable;
  builds_op_time: OpTimeTable;
  builds_op_qty: OpQtyTable;
  builds_run_outputs: RunOutputsTable;
  builds_run_inputs: RunInputsTable;
  builds_planned: PlannedTable;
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
