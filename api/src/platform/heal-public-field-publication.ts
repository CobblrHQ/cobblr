// DONE WHEN: every existing public page and surface holds a field snapshot.
// BORN WITH: ensurePortalPublication (portal); page/surface creation and new feeds capture the same definitions.
import { sql } from "kysely";
import { capturePublicFields, legacyPublicFields } from "@cobblr/platform-contract/public-field-publication";
import { meta } from "../db/meta.js";
import { withTenantDbForSweep } from "../db/tenant.js";
import { notePassFailure } from "./pass-failures.js";

import { markSwept, sweptClean, sweepVersion } from "./boot-sweep-marks.js";
import { noteHealShim } from "./heal-shim-log.js";

/** Somebody can already open the portal, or was asked to, or it was laid out. Otherwise the first invitation
 *  captures the fields, as it does for a workspace made today. */
async function portalInUse(orgId: string): Promise<boolean> {
  if (await meta.selectFrom("org_memberships").select("user_id").where("org_id", "=", orgId).where("role", "=", "guest").executeTakeFirst()) return true;
  if (await meta.selectFrom("workspace_invites").select("id").where("org_id", "=", orgId).where("role", "=", "guest").executeTakeFirst()) return true;
  const org = await meta.selectFrom("orgs").select("portal_config").where("id", "=", orgId).executeTakeFirst();
  return (org?.portal_config?.pinned_views?.length ?? 0) > 0;
}

/** One workspace's public pages, portal and feeds. Returns how many places had no field list. */
async function healOne(orgId: string): Promise<number> {
  let found = 0;
  const existing = await meta.selectFrom("orgs").select(["portal_published_fields", "publication_bootstrap"]).where("id", "=", orgId).executeTakeFirst();
  const feed = await meta.selectFrom("calendar_feeds").select("published_fields").where("org_id", "=", orgId).executeTakeFirst();
  const portal = existing?.portal_published_fields === null && (await portalInUse(orgId));
  if (portal || feed?.published_fields === null) {
    const snapshot = legacyPublicFields(await capturePublicFields(orgId), existing?.publication_bootstrap);
    if (portal) await meta.updateTable("orgs").set({ portal_published_fields: snapshot }).where("id", "=", orgId).where("portal_published_fields", "is", null).execute();
    await meta.updateTable("calendar_feeds").set({ published_fields: snapshot }).where("org_id", "=", orgId).where("published_fields", "is", null).execute();
    found++;
  }
  await withTenantDbForSweep(orgId, async (db) => {
    const exists = await sql<{ present: boolean }>`select to_regclass('core_public_surfaces_pages') is not null as present`.execute(db);
    if (!exists.rows[0]?.present) return;
    const pending = await sql<{ pending: boolean }>`select
      exists(select 1 from core_public_surfaces_pages where published_fields is null)
      or exists(select 1 from core_public_surfaces_surfaces where published_fields is null) as pending`.execute(db);
    if (!pending.rows[0]?.pending) return;
    found++;
    const snapshot = JSON.stringify(legacyPublicFields(await capturePublicFields(orgId), existing?.publication_bootstrap));
    await sql`update core_public_surfaces_pages set published_fields = ${snapshot}::jsonb where published_fields is null`.execute(db);
    await sql`update core_public_surfaces_surfaces set published_fields = ${snapshot}::jsonb where published_fields is null`.execute(db);
  });
  // Everything public here now holds its own list, so what the upgrade noted has served: kept, it would hold
  // this workspace's first guest to the fields of the upgrade day, where a new workspace shares today's.
  if (existing?.publication_bootstrap) await meta.updateTable("orgs").set({ publication_bootstrap: null }).where("id", "=", orgId).execute();
  return found;
}

/** A page with no field list shows no fields, so the workspaces somebody outside can already open are done before
 *  the api answers. Bounded: whatever is left is done in the sweep after listen. */
async function healWhatVisitorsSee(budgetMs = 60_000): Promise<void> {
  const until = Date.now() + budgetMs;
  const orgs = new Set<string>();
  for (const r of await meta.selectFrom("public_surface_tokens").select("org_id").distinct().where("enabled", "=", true).where("revoked_at", "is", null).execute()) orgs.add(r.org_id);
  for (const r of await meta.selectFrom("calendar_feeds").select("org_id").distinct().where("published_fields", "is", null).execute()) orgs.add(r.org_id);
  for (const r of await meta.selectFrom("org_memberships").select("org_id").distinct().where("role", "=", "guest").execute()) orgs.add(r.org_id);
  let done = 0;
  for (const id of orgs) {
    if (Date.now() > until) break;
    await healOne(id).catch((error: unknown) => notePassFailure("healPublicFieldPublication", id, error));
    done++;
  }
  console.log(`[public-fields] ${done} of ${orgs.size} workspaces a visitor can open done before listen`);
}

export async function healPublicFieldPublication(): Promise<void> {
  const version = sweepVersion(healPublicFieldPublication, healOne);
  if (await sweptClean("healPublicFieldPublication", version, healPublicFieldPublication, undefined, { first: healWhatVisitorsSee })) return;

  let found = 0;
  let failed = 0;
  for (const org of await meta.selectFrom("orgs").select("id").execute()) {
    try {
      found += await healOne(org.id);
    } catch (error) {
      failed++;
      notePassFailure("healPublicFieldPublication", org.id, error);
    }
  }
  await markSwept("healPublicFieldPublication", version, failed);
  await noteHealShim("api/src/platform/heal-public-field-publication.ts", found, failed);
}
