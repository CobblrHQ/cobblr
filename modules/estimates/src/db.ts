// Kysely table types for estimates. Column names match the migration
// (snake_case). Numeric columns come back from pg as strings.

import { sql, type ColumnType, type Generated, type Kysely, type RawBuilder } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";
import type { Charge, Material, Operation, Service } from "./schema.js";
import type { QuantityPrice } from "./pricing.js";
import type { Comparison, JobPlan } from "./comparison.js";

type Num = ColumnType<string, number | string | undefined, number | string>;
type NumOrNull = ColumnType<string | null, number | string | null | undefined, number | string | null>;
type Json<T> = ColumnType<T, RawBuilder<unknown> | undefined, RawBuilder<unknown>>;
type JsonOrNull<T> = ColumnType<T | null, RawBuilder<unknown> | null | undefined, RawBuilder<unknown> | null>;
/** Kept as a day (YYYY-MM-DD): read through dayText, never as a moment. */
type Day = ColumnType<string | null, string | null | undefined, string | null>;

export interface WorkCentresTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  basis: Generated<"piece" | "load">;
  labour_rate: Num;
  machine_rate: Num;
  setup_rate: NumOrNull;
  pieces_per_load: NumOrNull;
  load_minutes: NumOrNull;
  stations: Generated<number>;
  hours_per_day: NumOrNull;
  active: Generated<boolean>;
  notes: string | null;
  metadata: Json<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type EstimateStatus = "draft" | "quoted" | "accepted" | "declined";
export interface EstimatesTable {
  id: Generated<string>;
  number: string;
  version: Generated<number>;
  family_id: string;
  superseded_by: string | null;
  status: Generated<EstimateStatus>;
  customer_id: string | null;
  customer_name: string | null;
  customer_email: string | null;
  part_id: string | null;
  part_name: string;
  part_number: string | null;
  customer_part: Generated<boolean>;
  description: string | null;
  quantities: Json<number[]>;
  operations: Json<Operation[]>;
  materials: Json<Material[]>;
  services: Json<Service[]>;
  charges: Json<Charge[]>;
  scrap_pct: Num;
  markup_mode: Generated<"markup" | "margin">;
  markup_pct: Num;
  minimum_charge: Num;
  currency: string;
  valid_until: Day;
  priced: JsonOrNull<QuantityPrice[]>;
  order_id: string | null;
  order_line_id: string | null;
  quoted_qty: NumOrNull;
  accepted_qty: NumOrNull;
  customer_po: string | null;
  copied_from: JsonOrNull<{ kind: "estimate" | "job"; id: string; label: string; learned?: string[] }>;
  notes: string | null;
  metadata: Json<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type JobStatus = "open" | "closed" | "cancelled";
export interface JobsTable {
  id: Generated<string>;
  number: string;
  status: Generated<JobStatus>;
  estimate_id: string | null;
  order_id: string | null;
  order_line_id: string | null;
  customer_id: string | null;
  customer_name: string | null;
  customer_po: string | null;
  part_id: string | null;
  part_name: string;
  part_number: string | null;
  customer_part: Generated<boolean>;
  qty: ColumnType<string, number | string, number | string>;
  due_date: Day;
  currency: string;
  plan: Json<JobPlan>;
  build_id: string | null;
  planned_id: string | null;
  comparison: JsonOrNull<Comparison>;
  closed_at: Date | null;
  notes: string | null;
  metadata: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface EstimatesDB {
  estimates_counters: { kind: string; last_number: Generated<number> };
  estimates_work_centres: WorkCentresTable;
  estimates_estimates: EstimatesTable;
  estimates_jobs: JobsTable;
}

export const jsonb = (v: unknown): RawBuilder<unknown> => sql`${JSON.stringify(v)}::jsonb`;
/** A date column as the day it names: the driver's Date moves with the server's timezone. */
export const dayText = (column: "due_date" | "valid_until") => sql<string | null>`to_char(${sql.ref(column)}, 'YYYY-MM-DD')`.as(column);

/** E-0001, J-0001: one sequence per kind, never handed out twice. */
export async function nextNumber(trx: Kysely<EstimatesDB>, kind: "estimate" | "job"): Promise<string> {
  const row = await trx.insertInto("estimates_counters").values({ kind, last_number: 1 })
    .onConflict((oc) => oc.column("kind").doUpdateSet({ last_number: sql`estimates_counters.last_number + 1` as never }))
    .returning("last_number").executeTakeFirstOrThrow();
  return `${kind === "job" ? "J" : "E"}-${String(row.last_number).padStart(4, "0")}`;
}

/** The next version of one estimate: past the highest it ever had, a deleted one included, since a customer may
 *  hold that offer and a second one with its number would read as the same. */
export async function nextVersion(trx: Kysely<EstimatesDB>, familyId: string): Promise<number> {
  const top = await trx.selectFrom("estimates_estimates").select((eb) => eb.fn.max("version").as("version")).where("family_id", "=", familyId).executeTakeFirstOrThrow();
  const next = Number(top.version ?? 0) + 1;
  const row = await trx.insertInto("estimates_counters").values({ kind: `version:${familyId}`, last_number: next })
    .onConflict((oc) => oc.column("kind").doUpdateSet({ last_number: sql<number>`greatest(estimates_counters.last_number + 1, ${next}::int)` }))
    .returning("last_number").executeTakeFirstOrThrow();
  return Number(row.last_number);
}

export type OrgRole = OrgRoleName;
export interface TenantContext { org: { id: string; name: string; slug: string }; role: OrgRole }
interface RequestWithTenant {
  tenant?: TenantContext & { db: unknown };
  session?: { id: string; email: string; display_name: string };
}
export function tenantDb(req: Request): Kysely<EstimatesDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("estimates route called without tenant context");
  return t.db as Kysely<EstimatesDB>;
}
export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("estimates route called without tenant context");
  return { org: t.org, role: t.role };
}
export function sessionUser(req: Request): { id: string } | null {
  return (req as unknown as RequestWithTenant).session ?? null;
}
