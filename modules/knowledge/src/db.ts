// Kysely table types for knowledge. Column names match the migration
// (snake_case, no @map). Same tenant-context helpers as sibling modules.

import type { Generated, Kysely, Selectable } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface EntriesTable {
  id: Generated<string>;
  title: string;
  body: string | null;
  kind: string | null;
  pinned: Generated<boolean>;
  code: string | null;
  image_path: string | null;
  metadata: Generated<unknown>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  /** Under revision control: title, body and image are the released revision's. */
  controlled: Generated<boolean>;
  doc_status: DocStatus | null;
  rev: string | null;
  effective_date: string | null;
  current_revision_id: string | null;
  read_by: Generated<ReadBy>;
}

export type DocStatus = "unreleased" | "released" | "obsolete";
export type ReadBy = "nobody" | "everyone" | "named";
export type RevisionStatus = "draft" | "in_review" | "approved" | "released" | "obsolete";

export interface RevisionsTable {
  id: Generated<string>;
  entry_id: string;
  seq: number;
  rev: string;
  title: string;
  body: string | null;
  image_path: string | null;
  change_notes: string | null;
  status: Generated<RevisionStatus>;
  effective_date: string | null;
  read_again: Generated<boolean>;
  created_by: string | null;
  submitted_by: string | null;
  submitted_at: Date | null;
  asked_person: string | null;
  returned_note: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  approval_note: string | null;
  released_at: Date | null;
  obsoleted_at: Date | null;
  metadata: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}
export interface ReadersTable {
  entry_id: string;
  reader_kind: string;
  reader_id: string;
  reader_name: string;
  created_at: Generated<Date>;
}
export interface AcknowledgementsTable {
  id: Generated<string>;
  entry_id: string;
  revision_id: string;
  reader_kind: string;
  reader_id: string;
  reader_name: string;
  recorded_by: string | null;
  acknowledged_at: Generated<Date>;
}
export interface AttachmentsTable {
  entry_id: string;
  target_kind: string;
  target_id: string;
  target_title: string;
  created_by: string | null;
  created_at: Generated<Date>;
}

export interface PinsTable {
  id: Generated<string>;
  target_kind: string;
  target_id: string;
  target_title: string;
  entry_id: string;
  revision_id: string;
  rev: string;
  doc_title: string;
  doc_code: string | null;
  category: string | null;
  file: string | null;
  page: string | null;
  pinned_by: string | null;
  pinned_at: Generated<Date>;
  decided_revision_id: string | null;
  decision: "keep" | "move" | null;
  decision_reason: string | null;
  decided_by: string | null;
  decided_at: Date | null;
}

export interface KnowledgeDB {
  knowledge_pins: PinsTable;
  knowledge_entries: EntriesTable;
  knowledge_revisions: RevisionsTable;
  knowledge_readers: ReadersTable;
  knowledge_acknowledgements: AcknowledgementsTable;
  knowledge_attachments: AttachmentsTable;
}

export type Entry = Selectable<EntriesTable>;
export type Revision = Selectable<RevisionsTable>;
export type Pin = Selectable<PinsTable>;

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

export function tenantDb(req: Request): Kysely<KnowledgeDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("knowledge route called without tenant context");
  return t.db as Kysely<KnowledgeDB>;
}

export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("knowledge route called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(req: Request): { id: string; email: string; display_name: string } | null {
  return (req as unknown as RequestWithTenant).session ?? null;
}
