import { ActionRefusal, platform } from "@cobblr/platform-contract";
import { capturePublicFields, publicationGrant, publicationNames, legacyPublicFields, type PublicFieldBootstrap, type PublishedFields } from "@cobblr/platform-contract/public-field-publication";
import type { Kysely } from "kysely";
import type { CorePublicSurfacesDB } from "../db.js";

export async function publishFields(db: Kysely<CorePublicSurfacesDB>, orgId: string, target: "pages" | "surfaces" | "portal" | "calendar", id: string, kind: string, names: string[]): Promise<void> {
  const catalog = await capturePublicFields(orgId);
  const bootstrapDb = platform().db.meta as Kysely<{ orgs: { id: string; publication_bootstrap: PublicFieldBootstrap | null } }>;
  const bootstrap = (await bootstrapDb.selectFrom("orgs").select("publication_bootstrap").where("id", "=", orgId).executeTakeFirst())?.publication_bootstrap;
  const baseline: PublishedFields = bootstrap ? legacyPublicFields(catalog, bootstrap) : {};
  const available = catalog[kind] ?? [];
  const requested = names.includes("*") ? publicationNames(available) : names;
  const chosen = publicationGrant(available, requested);
  if (!requested.length || requested.some((name) => name.startsWith("@") || !available.includes(name))) throw new ActionRefusal("Choose fields that this collection has.");
  if (target === "portal" || target === "calendar") {
    const meta = platform().db.meta as Kysely<{
      orgs: { id: string; portal_published_fields: PublishedFields | null };
      calendar_feeds: { org_id: string; published_fields: PublishedFields | null };
    }>;
    await meta.transaction().execute(async (trx) => {
      if (target === "portal") {
        const row = await trx.selectFrom("orgs").select("portal_published_fields").where("id", "=", orgId).forUpdate().executeTakeFirstOrThrow();
        const prior = row.portal_published_fields ?? baseline;
        const snapshot = { ...prior, [kind]: [...new Set([...(prior[kind] ?? []), ...chosen])] };
        await trx.updateTable("orgs").set({ portal_published_fields: snapshot }).where("id", "=", orgId).execute();
      } else {
        const row = await trx.selectFrom("calendar_feeds").select("published_fields").where("org_id", "=", orgId).forUpdate().executeTakeFirstOrThrow();
        const prior = row.published_fields ?? baseline;
        const snapshot = { ...prior, [kind]: [...new Set([...(prior[kind] ?? []), ...chosen])] };
        await trx.updateTable("calendar_feeds").set({ published_fields: snapshot }).where("org_id", "=", orgId).execute();
      }
    });
    return;
  }
  const table = target === "pages" ? "core_public_surfaces_pages" : "core_public_surfaces_surfaces";
  await db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom(table).select(["id", "published_fields"]).where("id", "=", id).forUpdate().executeTakeFirst();
    if (!row) throw new ActionRefusal("That public page is no longer here.");
    const prior = row.published_fields ?? baseline;
    const snapshot: PublishedFields = { ...prior, [kind]: [...new Set([...(prior[kind] ?? []), ...chosen])] };
    await trx.updateTable(table).set({ published_fields: snapshot, updated_at: new Date() }).where("id", "=", id).execute();
  });
}

export function registerPublicationAction(): void {
  platform().actions.registerHandler("core-public-surfaces.publish-fields", async (ctx) => {
    const args = (ctx.args ?? {}) as { target?: string; page_id?: string; kind?: string; fields?: string };
    if (!args.page_id || !args.kind || !args.fields || (args.target !== "pages" && args.target !== "surfaces" && args.target !== "portal" && args.target !== "calendar")) throw new ActionRefusal("Choose a public page, collection and fields to publish.");
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<CorePublicSurfacesDB>;
    await publishFields(db, ctx.orgId, args.target, args.page_id, args.kind, args.fields.split(",").map((name) => name.trim()).filter(Boolean));
    return { ok: true, message: "Those fields are published. The page's visibility and layout still decide what visitors see." };
  });
}
