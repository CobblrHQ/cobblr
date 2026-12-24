// One card, once: "sign out everywhere" for a person who holds or held a
// full-access token from before a security update. Nobody's sign-ins are ended
// for them. Dismissing it, or pressing its button, ends it for good.

import { sql } from "kysely";
import { meta } from "../db/meta.js";

export const SECURITY_CARD_TIP = "security:sign-out-once";
// When this install took the update: the time its migration was applied. A new
// install applies it before anybody can make a token.
const UPDATE_MIGRATION = "%pair-code-sign-in-time.sql";

export async function showsSecurityCard(userId: string): Promise<boolean> {
  const user = await meta.selectFrom("users").select("tips").where("id", "=", userId).executeTakeFirst();
  const tips = user?.tips as { dismissed?: Record<string, unknown> } | null | undefined;
  if (!user || tips?.dismissed?.[SECURITY_CARD_TIP]) return false;
  // The migration runner's own ledger, which no migration creates.
  const update = (await sql<{ applied_at: Date }>`select applied_at from migrations where name like ${UPDATE_MIGRATION}`.execute(meta)).rows[0];
  if (!update) return false;
  const rows = await meta
    .selectFrom("api_tokens")
    .select(["scopes", "access", "source", "grant_id"])
    .where("user_id", "=", userId)
    .where("created_at", "<", update.applied_at)
    .execute();
  // Revoked and expired ones count: the person held them.
  return rows.some((t) => !t.scopes?.length && (t.access ?? "full") === "full" && !t.grant_id && t.source !== "oauth");
}
