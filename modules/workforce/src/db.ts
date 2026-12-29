// Kysely table types for workforce. Column names match the migration (snake_case).
// Numeric columns come back from pg as strings; coerce when doing math.

import type { Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface PayCodesTable {
  id: Generated<string>;
  code: string;
  name: string;
  multiplier: Generated<string>;
  archived: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CrewsTable {
  id: Generated<string>;
  name: string;
  notes: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ShiftsTable {
  id: Generated<string>;
  name: string;
  start_time: string;
  end_time: string;
  unpaid_break_minutes: Generated<number>;
  days: Generated<number[]>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface WorkersTable {
  id: Generated<string>;
  name: string;
  employee_no: string | null;
  badge_code: string | null;
  /** scrypt, salted. Never leaves the server: no response, resolver, activity row or log. */
  pin_hash: string | null;
  user_id: string | null;
  person_id: string | null;
  crew_id: string | null;
  shift_id: string | null;
  default_pay_code_id: string | null;
  active: Generated<boolean>;
  notes: string | null;
  metadata: Generated<unknown>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SkillsTable {
  id: Generated<string>;
  worker_id: string;
  skill: string;
  issued_on: string | null;
  expires_on: string | null;
  notes: string | null;
  created_at: Generated<Date>;
}

export interface ClockEntriesTable {
  unpaid_break_minutes: Generated<number>;
  id: Generated<string>;
  worker_id: string;
  clocked_in_at: Generated<Date>;
  clocked_out_at: Date | null;
  pay_code_id: string | null;
  source: Generated<"station" | "phone" | "admin">;
  note: string | null;
  edited_by: string | null;
  edited_at: Date | null;
}

export interface ClockChangesTable {
  id: Generated<string>;
  entry_id: string;
  worker_id: string;
  before: unknown;
  after: unknown;
  reason: string;
  changed_by: string | null;
  changed_at: Generated<Date>;
}

export interface OperationTimeTable {
  id: Generated<string>;
  worker_id: string;
  source_event_id: string;
  job_id: string | null;
  job_no: string | null;
  operation_id: string | null;
  operation_name: string | null;
  kind: string | null;
  minutes: string;
  ended_at: Generated<Date>;
}

export interface SettingsTable {
  id: Generated<number>;
  daily_overtime_after_minutes: number | null;
  weekly_overtime_after_minutes: number | null;
  week_starts_on: Generated<number>;
  overtime_pay_code_id: string | null;
  updated_at: Generated<Date>;
}

export interface PinFailuresTable {
  id: Generated<string>;
  employee_key: string;
  failed_at: Generated<Date>;
}

export interface WorkforceDB {
  workforce_pay_codes: PayCodesTable;
  workforce_crews: CrewsTable;
  workforce_shifts: ShiftsTable;
  workforce_workers: WorkersTable;
  workforce_skills: SkillsTable;
  workforce_clock_entries: ClockEntriesTable;
  workforce_clock_changes: ClockChangesTable;
  workforce_operation_time: OperationTimeTable;
  workforce_settings: SettingsTable;
  workforce_pin_failures: PinFailuresTable;
}

export type OrgRole = OrgRoleName;

export interface TenantContext {
  org: { id: string; name: string; slug: string };
  role: OrgRole;
}

interface RequestWithTenant {
  tenant?: { org: { id: string; name: string; slug: string }; role: OrgRole; db: unknown };
  session?: { id: string; email: string; display_name: string };
}

export function tenantDb(req: Request): Kysely<WorkforceDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("workforce route called without tenant context");
  return t.db as Kysely<WorkforceDB>;
}

export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("workforce route called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(req: Request): { id: string; email: string; display_name: string } | null {
  return (req as unknown as RequestWithTenant).session ?? null;
}
