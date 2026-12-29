// What a person was already told, by the event's own key: shared by every door that writes an inbox row.
import { countOf } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import type { MetaDB } from "../db/schema.js";

// Event identities outlive delivery windows and calendar days.
const EVENT_DAY = "event";
export type NoticeOrigin = {
  chainId: string | null;
  because: import("@cobblr/platform-contract/story").Because | null;
  ref?: { module: string; entityType: string; entityId: string };
};
export type NoticePart = { key?: string; message: string; link_url?: string; origin?: NoticeOrigin; /** The records this part names, so a summary is held to who may read each. */ about?: string[] };
export type ClaimedNotice = { origins?: NoticeOrigin[]; idempotencyKey?: string; lateParts?: NoticePart[]; message: string; link_url?: string; card?: { heading?: string; body?: string }; email?: { subject: string; text: string; html?: string }; discordMessage?: string };

/** One recipient's inbox writes are taken in turn, whichever door they come through. */
export async function lockInbox(trx: Kysely<MetaDB>, orgId: string, userId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`notification-inbox:${orgId}:${userId}`}, 0))`.execute(trx);
}

/** What of this notice is still news: the parts nobody was told, or the notice that already said it all. */
export async function unsaidEvents<T extends ClaimedNotice>(trx: Kysely<MetaDB>, orgId: string, userId: string, params: T): Promise<{ toldIn: string } | { notice: T; keys: string[] }> {
  const parts = params.lateParts;
  const keysOf = (from: readonly NoticePart[] | undefined) => [...new Set([params.idempotencyKey, ...(from ?? []).map((part) => part.key)].filter((key): key is string => !!key))];
  const keys = keysOf(parts);
  if (!keys.length) return { notice: params, keys };
  const claims = await trx.selectFrom("notification_subject_claims").select(["subject", "notification_id"])
    .where("org_id", "=", orgId).where("user_id", "=", userId).where("day", "=", EVENT_DAY).where("subject", "in", keys).execute();
  const older = await trx.selectFrom("notifications").select(["dedupe_key", "id"])
    .where("org_id", "=", orgId).where("user_id", "=", userId).where("dedupe_key", "in", keys).execute();
  const told = new Map([...claims.map((row) => [row.subject, row.notification_id] as const), ...older.map((row) => [row.dedupe_key!, row.id] as const)]);
  const fresh = parts?.filter((part) => !part.key || !told.has(part.key));
  const before = told.get(params.idempotencyKey ?? "") ?? (fresh && !fresh.length ? told.values().next().value : undefined);
  if (before) return { toldIn: before };
  let notice = fresh ? { ...params, lateParts: fresh, origins: fresh.flatMap((part) => part.origin ? [part.origin] : []) } : params;
  if (fresh && fresh.length !== parts!.length) {
    const heading = countOf(fresh.length, "update") + " found late";
    const message = `${heading}: ${fresh.map((part) => part.message).join("; ")}`;
    const links = new Set(fresh.map((part) => part.link_url));
    notice = { ...notice, message, card: { heading, body: fresh.map((part) => part.message).join("\n") },
      link_url: links.size === 1 ? fresh[0]!.link_url ?? "/me/notifications" : "/me/notifications", discordMessage: undefined,
      email: params.email ? { ...params.email, subject: heading, text: message, html: undefined } : undefined };
  }
  return { notice, keys: keysOf(fresh) };
}

export async function claimEvents(trx: Kysely<MetaDB>, orgId: string, userId: string, keys: readonly string[], notificationId: string): Promise<void> {
  if (!keys.length) return;
  await trx.insertInto("notification_subject_claims").values(keys.map((subject) => ({ org_id: orgId, user_id: userId, day: EVENT_DAY, subject, notification_id: notificationId }))).execute();
}
