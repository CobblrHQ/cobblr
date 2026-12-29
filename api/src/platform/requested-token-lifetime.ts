import { REQUESTED_TOKEN_SOURCE, requestedTokenProvenance } from "@cobblr/platform-contract/person-settings";
import { sql } from "kysely";
import { meta } from "../db/meta.js";

/** A missing recipient or an uncollected hand-off never leaves a working credential behind. */
export async function requestedTokenStillLive(token: { id: string; org_id: string | null; source: string | null; meta: unknown }, now: Date): Promise<boolean> {
  if (token.source !== REQUESTED_TOKEN_SOURCE) return true;
  const provenance = requestedTokenProvenance(token.meta);
  if (provenance && (!provenance.handoff_id || provenance.collected_at)) return true;
  const handoff = provenance?.handoff_id && token.org_id ? await meta.selectFrom("secret_handoffs").select(["status", "collect_by"]).where("id", "=", provenance.handoff_id).where("org_id", "=", token.org_id).executeTakeFirst() : null;
  if (handoff?.status === "collected") return true;
  if (handoff?.status === "approved" && handoff.collect_by && new Date(handoff.collect_by) > now) return true;
  const revoked = await meta.updateTable("api_tokens").set({ revoked_at: now }).where("id", "=", token.id).where("revoked_at", "is", null)
    .where(sql<boolean>`meta->>'collected_at' is null`).returning("id").executeTakeFirst();
  if (revoked) return false;
  // A collection and recipient removal may have finished since our snapshot.
  const latest = await meta.selectFrom("api_tokens").select(["revoked_at", "meta"]).where("id", "=", token.id).executeTakeFirst();
  return !!latest && !latest.revoked_at && !!requestedTokenProvenance(latest.meta)?.collected_at;
}

export async function revokeUncollectedRequestedTokens(orgId: string, now: Date): Promise<void> {
  const tokens = await meta.selectFrom("api_tokens").select(["id", "org_id", "source", "meta"]).where("org_id", "=", orgId).where("source", "=", REQUESTED_TOKEN_SOURCE).where("revoked_at", "is", null).execute();
  for (const token of tokens) await requestedTokenStillLive(token, now);
}
