// records:remove-entry: the Undo of records:add-entry. The entry and its link.

import { sql, type Kysely } from "kysely";
import { platform, requireActionEntity, type ActionInvokeContext } from "@cobblr/platform-contract";
import type { RecordsDB } from "../db.js";

const refused = (error: string) => ({ ok: false as const, error });

export async function removeEntry(ctx: ActionInvokeContext, entry: { id: string } = requireActionEntity(ctx)) {
  const a = (ctx.args ?? {}) as Record<string, string>;
  const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<RecordsDB>;
  const gone = await platform().activity.transaction(ctx.orgId, db, async (trx, log) => {
    const row = await trx
      .deleteFrom("records_records")
      .where("id", "=", entry.id)
      .where("instance", "=", sql<string>`${a.list}`)
      .returning("id")
      .executeTakeFirst();
    if (row) await log({
      orgId: ctx.orgId,
      userId: ctx.userId,
      action: "record_deleted",
      ref: { module: "records", entityType: "record", entityId: entry.id },
    });
    return !!row;
  });
  if (!gone) return { ...refused("It is already gone."), skipped: true as const };
  // The record first, then its link: the reverse of the write.
  await platform().pairings.remove({
    orgId: ctx.orgId,
    sourceKind: `${a.list}:item`,
    sourceId: entry.id,
    targetKind: a.subject_kind!,
    targetId: a.subject_id!,
    relationshipKind: a.relationship!,
  });
  // event-loss-ok: The saved configuration or record is authoritative; this optional change notice may be missed without losing the write.
  platform().events.emit("records.record.deleted", { orgId: ctx.orgId, recordId: entry.id, instance: a.list! });
  return { ok: true as const, summary: "Entry removed." };
}

export function registerRemoveEntry(): void {
  platform().actions.registerHandler("records.remove-entry", (ctx) => removeEntry(ctx, requireActionEntity(ctx)));
}
