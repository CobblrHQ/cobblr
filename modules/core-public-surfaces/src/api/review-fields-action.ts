import { saidLabel } from "@cobblr/platform-contract/activity-said";
import { platform } from "@cobblr/platform-contract";
import { publicFieldPublished, type PublishedFields } from "@cobblr/platform-contract/public-field-publication";
import type { Kysely } from "kysely";
import type { CorePublicSurfacesDB } from "../db.js";

interface PublicationChoice {
  kind: string;
  name: string;
  label: string;
  fieldId?: string;
}

export async function publicationChoiceDefinitions(orgId: string): Promise<PublicationChoice[]> {
  const out = new Map<string, PublicationChoice>();
  for (const [kind, names] of Object.entries(platform().calendar.publicationFields?.() ?? {})) {
    for (const name of names) out.set(`${kind}\0${name}`, { kind, name, label: saidLabel(name) });
  }
  for (const kind of await platform().entities.listKindsForOrg(orgId)) {
    for (const f of kind.fields) out.set(`${kind.id}\0${f.name}`, { kind: kind.id, name: f.name, label: saidLabel(f.name, f.label) });
    for (const f of await platform().entities.fieldsFor(orgId, kind.id)) out.set(`${kind.id}\0${f.name}`, { kind: kind.id, name: f.name, label: saidLabel(f.name, f.display_label), fieldId: f.id });
  }
  return [...out.values()];
}

export function publicationChoices(snapshot: PublishedFields | null | undefined, definitions: readonly PublicationChoice[]) {
  return definitions.map(({ kind, name, label, fieldId }) => ({ kind, name, label, published: publicFieldPublished(snapshot, kind, name, fieldId) }));
}

export function registerReviewFieldsAction(): void {
  platform().actions.registerHandler("core-public-surfaces.review-fields", async (ctx) => {
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<CorePublicSurfacesDB>;
    const pages = await db.selectFrom("core_public_surfaces_pages").select(["id", "name", "published_fields"]).execute();
    const surfaces = await db.selectFrom("core_public_surfaces_surfaces").select(["id", "name", "published_fields"]).where("scope_type", "!=", "page").where("revoked_at", "is", null).execute();
    const meta = platform().db.meta as Kysely<{ orgs: { id: string; portal_published_fields: PublishedFields | null }; calendar_feeds: { org_id: string; published_fields: PublishedFields | null } }>;
    const portal = await meta.selectFrom("orgs").select("portal_published_fields").where("id", "=", ctx.orgId).executeTakeFirst();
    const calendar = await meta.selectFrom("calendar_feeds").select("published_fields").where("org_id", "=", ctx.orgId).executeTakeFirst();
    const definitions = await publicationChoiceDefinitions(ctx.orgId);
    const doors = [
      ...pages.map((p) => ({ ...p, target: "pages" })),
      ...surfaces.map((p) => ({ ...p, target: "surfaces" })),
      { id: "portal", name: "Guest portal", target: "portal", published_fields: portal?.portal_published_fields },
      ...(calendar ? [{ id: "calendar", name: "Calendar subscription", target: "calendar", published_fields: calendar.published_fields }] : []),
    ];
    return { ok: true, pages: doors.map((door) => ({ id: door.id, name: door.name, target: door.target,
      fields: publicationChoices(door.published_fields, definitions),
    })) };
  });
}
