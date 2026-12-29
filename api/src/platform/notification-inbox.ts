import { randomUUID } from "node:crypto";
import { sql, type Selectable, type Kysely } from "kysely";
import type { AttentionDeclaration } from "@cobblr/platform-contract";
import type { MetaDB, NotificationsTable, NotificationChannel } from "../db/schema.js";
import { arrivedEverywhere } from "@cobblr/platform-contract/day";
import { claimEvents, lockInbox, unsaidEvents, type ClaimedNotice } from "./notice-events.js";
import { groupByClaimKey, narrowToWhatIsNew, subjectsUnder } from "./attention-subject.js";

type Notice = AttentionDeclaration & ClaimedNotice & Parameters<typeof narrowToWhatIsNew>[0] & {
  orgId: string; userId: string;
};
type InboxRow = { id: string; delivered_via: NotificationChannel[] };

export async function saveInboxNotice<T extends Notice>(db: Kysely<MetaDB>, notice: T,
  save: (trx: Kysely<MetaDB>, notice: T, id: string) => Promise<InboxRow>,
): Promise<{ row: InboxRow | null; fresh: boolean; toldIn?: string | null; eventTold?: boolean; replay?: Pick<Selectable<NotificationsTable>, "message" | "card" | "actions"> }> {
  return db.transaction().execute(async (trx) => {
    // One recipient's claims and inbox row commit together, including overlapping producers.
    await lockInbox(trx, notice.orgId, notice.userId);
    if (notice.idempotencyKey) {
      const old = await trx.selectFrom("notifications").select(["id", "delivered_via", "message", "card", "actions"])
        .where("org_id", "=", notice.orgId).where("user_id", "=", notice.userId)
        .where("dedupe_key", "=", notice.idempotencyKey).executeTakeFirst();
      if (old) return { row: old, fresh: false, replay: old };
    }
    // Told already, alone or inside a summary: asked before the day's subjects are claimed, so none is spent on it.
    const news = await unsaidEvents(trx, notice.orgId, notice.userId, notice);
    if ("toldIn" in news) return { row: null, fresh: false, toldIn: news.toldIn, eventTold: true };
    notice = news.notice;
    const id = randomUUID();
    if (notice.subjects?.length) {
      const day = notice.subjectDay ?? arrivedEverywhere(new Date());
      await trx.deleteFrom("notification_subject_claims")
        .where("org_id", "=", notice.orgId).where("user_id", "=", notice.userId).where("day", "=", day)
        .where("notification_id", "not in", trx.selectFrom("notifications").select("id")).execute();
      const groups = groupByClaimKey(notice.subjects);
      const won = await trx.insertInto("notification_subject_claims")
        .values([...groups.keys()].map((subject) => ({ org_id: notice.orgId, user_id: notice.userId, day, subject, notification_id: id })))
        .onConflict((oc) => oc.columns(["org_id", "user_id", "day", "subject"]).doNothing()).returning("subject").execute();
      if (!won.length) {
        const told = await trx.selectFrom("notification_subject_claims").select("notification_id")
          .where("org_id", "=", notice.orgId).where("user_id", "=", notice.userId).where("day", "=", day)
          .where("subject", "in", [...groups.keys()]).executeTakeFirst();
        return { row: null, fresh: false, toldIn: told?.notification_id };
      }
      if (won.length < groups.size) notice = narrowToWhatIsNew(notice, subjectsUnder(groups, new Set(won.map((r) => r.subject))));
    }
    const row = await save(trx, notice, id);
    await claimEvents(trx, notice.orgId, notice.userId, news.keys, row.id);
    return { row, fresh: true };
  });
}

export async function deliverInboxChannels(db: Kysely<MetaDB>, id: string, channels: readonly NotificationChannel[], send: (channel: NotificationChannel) => Promise<boolean>) {
  const row = await db.selectFrom("notifications").select("delivered_via").where("id", "=", id).executeTakeFirstOrThrow();
  const completed = new Set(row.delivered_via);
  return Promise.all(channels.map(async (name) => {
    if (completed.has(name)) return { name, ok: true };
    try {
      const ok = await send(name);
      if (ok) await sql`update notifications set delivered_via = array(select distinct unnest(delivered_via || array[${name}]::text[])) where id = ${id}`.execute(db);
      return { name, ok };
    } catch (err) {
      console.error(`[notify] channel ${name} failed:`, err);
      return { name, ok: false };
    }
  }));
}
