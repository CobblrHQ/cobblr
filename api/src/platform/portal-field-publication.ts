import { capturePublicFields, legacyPublicFields } from "@cobblr/platform-contract/public-field-publication";
import { meta } from "../db/meta.js";

/** The first invitation publishes the portal's current fields once. */
export async function ensurePortalPublication(orgId: string): Promise<void> {
  const row = await meta.selectFrom("orgs").select(["portal_published_fields", "publication_bootstrap"]).where("id", "=", orgId).executeTakeFirst();
  if (row?.portal_published_fields !== null) return;
  const snapshot = legacyPublicFields(await capturePublicFields(orgId), row?.publication_bootstrap);
  await meta.updateTable("orgs").set({ portal_published_fields: snapshot }).where("id", "=", orgId).where("portal_published_fields", "is", null).execute();
}
