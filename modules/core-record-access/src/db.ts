// Mirrors migrations/0001_init.sql.
import type { Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface LabelsTable {
  id: Generated<string>;
  name: string;
  banner: string;
  handling: string | null;
  color: Generated<string>;
  audience: string[] | null;
  allow_public: Generated<boolean>;
  allow_ai: Generated<boolean>;
  position: Generated<number>;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}
export interface RulesTable {
  record_id: string;
  record_kind: string;
  subject_instance: Generated<string | null>;
  subject_table_prefix: Generated<string | null>;
  audience: string[];
  note: string | null;
  set_by: string | null;
  set_at: Generated<Date>;
}
export interface MarksTable {
  record_id: string;
  record_kind: string;
  label_id: string;
  marked_by: string | null;
  marked_at: Generated<Date>;
}
export interface ExportsTable {
  id: Generated<string>;
  record_id: string;
  record_kind: string;
  record_title: string;
  label_names: string[];
  user_id: string | null;
  user_name: string | null;
  how: string;
  detail: string | null;
  at: Generated<Date>;
}
export interface RecordAccessDB {
  core_record_access_labels: LabelsTable;
  core_record_access_rules: RulesTable;
  core_record_access_marks: MarksTable;
  core_record_access_exports: ExportsTable;
}

interface RequestWithTenant {
  tenant?: { org: { id: string; name: string; slug: string }; role: OrgRoleName; db: unknown };
  session?: { id: string; display_name: string };
}
export function tenant(req: Request) {
  const { tenant: t, session } = req as unknown as RequestWithTenant;
  if (!t || !session) throw new Error("core-record-access route called without tenant context");
  return { orgId: t.org.id, role: t.role, db: t.db as Kysely<RecordAccessDB>, userId: session.id };
}
