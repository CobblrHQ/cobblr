// Kysely table types for core-locations. Mirrors
// migrations/0001_init.sql.

import type { Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface LocationsTable {
  id: Generated<string>;
  name: string;
  short_name: string | null;
  parent_id: string | null;
  depth: Generated<number>;
  position: Generated<number>;
  kind: Generated<"container" | "area">;
  metadata: Generated<Record<string, unknown>>;
  description: string | null;
  notes: string | null;
  image_path: string | null;
  /** migrations/0008: the person kept this name beside another of it on purpose. */
  duplicate_ok: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

/** migrations/0004_deleted_places.sql: what a place delete took with it. */
export interface DeletedPlacesTable {
  id: string;
  name: string;
  rows: unknown;
  placements: Generated<unknown>;
  deleted_by: string | null;
  deleted_at: Generated<Date>;
}

/** migrations/0005_plan_drafts.sql: a planning layout, and what applying it did. */
export interface PlanDraftsTable {
  id: Generated<string>;
  location_id: string;
  name: string;
  body: Generated<unknown>;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  applied_at: Date | null;
  applied: unknown | null;
}

export interface CoreLocationsDB {
  core_locations_locations: LocationsTable;
  core_locations_deleted: DeletedPlacesTable;
  core_locations_plan_drafts: PlanDraftsTable;
}

/** Re-exported from the contract so this module cannot fall behind the
 *  vocabulary. It already had: this line used to omit "editor". */
export type OrgRole = OrgRoleName;

interface RequestWithTenant {
  tenant?: {
    org: { id: string; name: string; slug: string };
    role: OrgRole;
    db: unknown;
  };
  session?: { id: string; email: string; display_name: string };
}

export function tenantDb(req: Request): Kysely<CoreLocationsDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-locations called without tenant context");
  return t.db as Kysely<CoreLocationsDB>;
}

export function tenantContext(req: Request) {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-locations called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(req: Request) {
  const s = (req as unknown as RequestWithTenant).session;
  if (!s) throw new Error("core-locations called without session");
  return s;
}
