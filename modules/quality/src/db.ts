// Kysely table types for quality. Column names match the migration (snake_case).
// Numeric columns come back from pg as strings; coerce when doing math.

import type { ColumnType, Generated, Kysely, Selectable } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";
import type { BlockedAct } from "@cobblr/platform-contract";
import type { Characteristic, Disposition, JudgedReading, Sampling } from "./rules.js";

type Json<T> = ColumnType<T, unknown, unknown>;
type Stamps = { metadata: Generated<Record<string, unknown>>; created_at: Generated<Date>; updated_at: Generated<Date> };

export interface PlansTable extends Stamps {
  id: Generated<string>;
  name: string;
  description: string | null;
  subject_kind: string | null;
  subject_id: string | null;
  subject_title: string | null;
  step: string | null;
  sampling: Json<Sampling>;
  characteristics: Json<Characteristic[]>;
  active: Generated<boolean>;
}

export interface InspectionsTable extends Stamps {
  id: Generated<string>;
  number: Generated<number>;
  plan_id: string | null;
  plan_name: string;
  subject_kind: string;
  subject_id: string;
  subject_title: string;
  step: string | null;
  lot: string | null;
  lot_size: number | null;
  sample_size: number;
  characteristics: Json<Characteristic[]>;
  results: Json<JudgedReading[]>;
  failed_pieces: Generated<number>;
  result: "pass" | "fail";
  ncr_id: string | null;
  reinspection: Generated<boolean>;
  inspected_by: string | null;
  notes: string | null;
}

export interface HoldsTable extends Stamps {
  id: Generated<string>;
  number: Generated<number>;
  subject_kind: string;
  subject_id: string;
  subject_title: string;
  qty: string | null;
  lot: string | null;
  acts: Generated<BlockedAct[]>;
  reason: string;
  status: Generated<"held" | "released">;
  inspection_id: string | null;
  ncr_id: string | null;
  placed_by: string | null;
  released_by: string | null;
  released_at: Date | null;
  release_note: string | null;
}

export interface StockCost { qty: number; unitCost: number; currency: string; on: string }

export interface StockCostOutboxTable {
  ncr_id: string;
  costs: Json<StockCost[]>;
  seq: Generated<string>;
  told_seq: Generated<string>;
  completed: ColumnType<string[], never, unknown>;
  attempts: Generated<number>;
  last_error: string | null;
  next_attempt_at: Generated<Date>;
}

export interface NcrsTable extends Stamps {
  stock_cost: ColumnType<StockCost | null, StockCost | null | undefined, unknown>;
  id: Generated<string>;
  number: Generated<number>;
  title: string;
  description: string | null;
  source: Generated<"inspection" | "customer_return" | "manual">;
  subject_kind: string | null;
  subject_id: string | null;
  subject_title: string | null;
  step: string | null;
  lot: string | null;
  qty: string | null;
  covered_qty: ColumnType<string | null, string | null | undefined, string | null>;
  /** The floor job a rework or scrap decision was carried out on. */
  job_id: ColumnType<string | null, string | null | undefined, string | null>;
  job_no: ColumnType<string | null, string | null | undefined, string | null>;
  split_from: ColumnType<string | null, string | null | undefined, string | null>;
  status: Generated<"open" | "dispositioned" | "closed">;
  disposition: Disposition | null;
  disposition_note: string | null;
  disposition_done: Generated<boolean>;
  disposed_by: string | null;
  disposed_at: Date | null;
  cause: string | null;
  corrective_action: string | null;
  opened_by: string | null;
  closed_by: string | null;
  closed_at: Date | null;
}

export interface CertificateTemplatesTable extends Stamps {
  id: Generated<string>;
  name: string;
  title: Generated<string>;
  customer: string | null;
  spec: string | null;
  statement: string;
  signer_title: string | null;
  show_results: Generated<boolean>;
  needs_inspection: Generated<boolean>;
  active: Generated<boolean>;
}

/** One line of a certificate, as certified. */
export interface CertificateLine {
  item_id: string;
  description: string;
  qty: number;
  lots: string[];
  results: { inspection_id: string; number: string; plan: string; date: string; lot: string | null; summary: string[]; accepted_under: string | null }[];
}

export interface CertificatesTable extends Stamps {
  id: Generated<string>;
  number: Generated<number>;
  order_id: string;
  order_title: string;
  shop_name: string;
  customer: string | null;
  po_number: string | null;
  shipment: string | null;
  template_id: string | null;
  title: string;
  spec: string | null;
  statement: string;
  lines: Json<CertificateLine[]>;
  show_results: Generated<boolean>;
  signed_by: string | null;
  signed_name: string;
  signer_title: string | null;
  file_id: string | null;
  voided_at: Date | null;
  voided_by: string | null;
  void_reason: string | null;
}

export interface QualityDB {
  quality_certificate_templates: CertificateTemplatesTable;
  quality_certificates: CertificatesTable;
  quality_plans: PlansTable;
  quality_inspections: InspectionsTable;
  quality_holds: HoldsTable;
  quality_ncrs: NcrsTable;
  quality_stock_cost_outbox: StockCostOutboxTable;
}

export type Plan = Selectable<PlansTable>;
export type Inspection = Selectable<InspectionsTable>;
export type Hold = Selectable<HoldsTable>;
export type Ncr = Selectable<NcrsTable>;

export type CertificateTemplate = Selectable<CertificateTemplatesTable>;
export type Certificate = Selectable<CertificatesTable>;

export type OrgRole = OrgRoleName;

export interface TenantContext {
  org: { id: string; name: string; slug: string };
  role: OrgRole;
}

interface RequestWithTenant {
  tenant?: { org: { id: string; name: string; slug: string }; role: OrgRole; db: unknown };
  session?: { id: string; email: string; display_name: string };
}

function tenant(req: Request) {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("quality route called without tenant context");
  return t;
}
export const tenantDb = (req: Request): Kysely<QualityDB> => tenant(req).db as Kysely<QualityDB>;
export const tenantContext = (req: Request): TenantContext => ({ org: tenant(req).org, role: tenant(req).role });
export const sessionUser = (req: Request): { id: string } | null => (req as unknown as RequestWithTenant).session ?? null;
