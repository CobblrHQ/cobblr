// Kysely table types for core-apps. Mirrors migrations/0001_init.sql.
// Same boundary-casting pattern as sibling modules (core-views).

import type { Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface AppsTable {
  id: Generated<string>;
  slug: string;
  name: string;
  icon: string | null;
  /** Capability a member must hold to see this app in their portal
   *  nav. Null = any member of the workspace. owner/admin implicitly
   *  hold everything. */
  visible_capability: string | null;
  /** Ordered pages → ordered blocks. Validated by the AppDefinition
   *  zod schema in api/apps.ts; opaque jsonb at the DB layer. */
  pages: Generated<unknown>;
  /** Optional per-app theme tokens (palette/font/radius) the App Player
   *  applies as CSS variables. Validated by the Theme zod schema in
   *  api/apps.ts; null = Cobblr defaults. */
  theme: unknown | null;
  created_by: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  /** Who wrote the current version (a person, or which assistant connection).
   *  Null on an app that predates the record: a person's, in the editor. */
  authored_by: Generated<unknown | null>;
  authored_at: Generated<Date | null>;
  /** The app's custom code was written or changed by an assistant and runs only
   *  for the workspace owner until they allow it for everyone (#9920). */
  code_held: Generated<boolean>;
  code_allowed_by: Generated<string | null>;
  code_allowed_at: Generated<Date | null>;
}

/** One row per saved version of an app: who wrote it, and whether it changed the code. */
export interface AppVersionsTable {
  id: Generated<string>;
  app_slug: string;
  version: number;
  authored_by: unknown;
  change: Generated<string>;
  code_changed: Generated<boolean>;
  authored_at: Generated<Date>;
}

/** Per-app key/value scratchpad for Tier-B custom apps (e.g. the Outfit
 *  Planner's saved looks). Written only through the capability-gated bridge
 *  by members who can open the app — NOT arbitrary entity write access. */
export interface AppDataTable {
  id: Generated<string>;
  app_slug: string;
  key: string;
  value: Generated<unknown>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface CoreAppsDB {
  core_apps_apps: AppsTable;
  core_apps_app_data: AppDataTable;
  core_apps_app_versions: AppVersionsTable;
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

export function tenantDb(req: Request): Kysely<CoreAppsDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-apps route called without tenant context");
  return t.db as Kysely<CoreAppsDB>;
}

export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-apps route called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(
  req: Request,
): { id: string; email: string; display_name: string } | null {
  return (req as unknown as RequestWithTenant).session ?? null;
}
