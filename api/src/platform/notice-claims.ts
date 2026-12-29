import type { Kysely } from "kysely";
import type { MetaDB } from "../db/schema.js";
import { meta } from "../db/meta.js";
import { claimEvents, lockInbox, unsaidEvents, type ClaimedNotice } from "./notice-events.js";
export type { NoticeOrigin, NoticePart } from "./notice-events.js";

export async function storeNotice<T extends ClaimedNotice>(
  orgId: string, userId: string, params: T,
  write: (db: Kysely<MetaDB>, notice: T) => Promise<{ id: string } | undefined>,
): Promise<{ inserted?: { id: string }; existingId?: string; notice: T }> {
  if (!params.idempotencyKey && !params.lateParts?.some((part) => part.key)) return { inserted: await write(meta, params), notice: params };
  return meta.transaction().execute(async (trx) => {
    await lockInbox(trx, orgId, userId);
    const news = await unsaidEvents(trx, orgId, userId, params);
    if ("toldIn" in news) return { existingId: news.toldIn, notice: params };
    const inserted = await write(trx, news.notice);
    if (!inserted) throw new Error("notification claim did not store its message");
    await claimEvents(trx, orgId, userId, news.keys, inserted.id);
    return { inserted, notice: news.notice };
  });
}
