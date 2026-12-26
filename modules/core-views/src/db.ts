// Kysely table types for core-views. Mirrors
// migrations/0001_init.sql. Same boundary-casting pattern as
// sibling modules.

import type { Generated, Kysely } from "kysely";
import type { Request } from "express";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";

export interface BundleViewBase {
  name: string;
  view_type: string;
  config: Record<string, unknown>;
  is_default: boolean;
  pinned: boolean;
}

export interface ViewsTable {
  id: Generated<string>;
  entity_kind: string;
  name: string;
  view_type: string;
  config: Generated<Record<string, unknown>>;
  is_default: Generated<boolean>;
  /** v0.3: explicit pin flag so the dashboard can render the views
   *  the user actually wants pinned instead of the first 2 shared. */
  pinned: Generated<boolean>;
  owner_user_id: string | null;
  /** The roles a shared view is for; null is everyone. */
  shared_roles: Generated<string[] | null>;
  /** v1.5: bundle that shipped this view, if any. Cleared on bundle
   *  uninstall (manual cascade — bundles table lives cross-DB). */
  bundle_id: string | null;
  /** v1.5: module whose `contributes.savedViews` shipped this view,
   *  if any. Cleared on module disable. */
  source_module: string | null;
  /** v1.7: the view's stable name inside its bundle; a rename does not move it. */
  bundle_key: string | null;
  /** v1.7: the view as the bundle last installed it, so what a person changed is
   *  the difference and "reset to the bundle's version" has something to put back. */
  bundle_base: Generated<BundleViewBase | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface SendsTable {
  id: Generated<string>;
  view_id: string;
  user_id: string;
  every: string;
  on_day: number | null;
  hour: number;
  time_zone: string;
  next_at: Date;
  last_sent_at: Date | null;
  off: Generated<boolean>;
  last_error: Generated<string | null>;
  created_at: Generated<Date>;
}

export interface CoreViewsDB {
  core_views_views: ViewsTable;
  core_views_sends: SendsTable;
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

export function tenantDb(req: Request): Kysely<CoreViewsDB> {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-views route called without tenant context");
  return t.db as Kysely<CoreViewsDB>;
}

export function tenantContext(req: Request): TenantContext {
  const t = (req as unknown as RequestWithTenant).tenant;
  if (!t) throw new Error("core-views route called without tenant context");
  return { org: t.org, role: t.role };
}

export function sessionUser(
  req: Request,
): { id: string; email: string; display_name: string } | null {
  return (req as unknown as RequestWithTenant).session ?? null;
}
