// DONE WHEN: no pre-fix discussion source uses a known instance kind, on every release surface.
// BORN WITH: instance moves retain discussion's stableKind source.
import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { registerHealPass } from "@cobblr/platform-contract/heal-pass";
import type { CoreDiscussionDB } from "./db.js";

const BATCH = 25;

export async function healMovedConversations(db: Kysely<CoreDiscussionDB>, orgId: string, since: Date): Promise<number> {
  let healed = 0;
  const sources = await sql<{ source_module: string; source_type: string }>`
    select source_module, source_type from core_discussion_conversations where created_at < ${since}
    union select source_module, source_type from core_discussion_follows where created_at < ${since}
  `.execute(db);
  for (const source of sources.rows) {
    const kind = source.source_type.includes(":") ? source.source_type : `${source.source_module}:${source.source_type}`;
    const base = await platform().entities.baseKindOf(orgId, kind);
    if (base === kind) continue;
    const [module, type, extra] = base.split(":");
    if (!module || !type || extra) continue;
    // A batch at a time until this source is empty: every row handled below has left it.
    for (;;) {
      const rows = await db.selectFrom("core_discussion_conversations").select("id")
        .where("source_module", "=", source.source_module).where("source_type", "=", source.source_type)
        .where("created_at", "<", since).orderBy("id").limit(BATCH).execute();
      for (const { id } of rows) {
        healed += await db.transaction().execute(async (trx) => {
          const old = await trx.selectFrom("core_discussion_conversations").selectAll().where("id", "=", id)
            .where("source_module", "=", source.source_module).where("source_type", "=", source.source_type)
            .where("created_at", "<", since).forUpdate().executeTakeFirst();
          if (!old) return 0;
          // Insert before locking the winner: a first comment can create it concurrently.
          await trx.insertInto("core_discussion_conversations").values({
            source_module: module, source_type: type, source_id: old.source_id,
            created_at: old.created_at, updated_at: old.updated_at,
            resolved_at: old.resolved_at, resolved_by: old.resolved_by,
          }).onConflict((oc) => oc.columns(["source_module", "source_type", "source_id"]).doNothing()).execute();
          const winner = await trx.selectFrom("core_discussion_conversations").selectAll()
            .where("source_module", "=", module).where("source_type", "=", type).where("source_id", "=", old.source_id)
            .forUpdate().executeTakeFirstOrThrow();
          await trx.updateTable("core_discussion_comments").set({ conversation_id: winner.id }).where("conversation_id", "=", old.id).execute();
          await sql`insert into core_discussion_reads (conversation_id, user_id, last_read_at)
            select ${winner.id}::uuid, user_id, last_read_at from core_discussion_reads where conversation_id = ${old.id}::uuid
            on conflict (conversation_id, user_id) do update set last_read_at = greatest(core_discussion_reads.last_read_at, excluded.last_read_at)`.execute(trx);
          if (old.updated_at > winner.updated_at) {
            await trx.updateTable("core_discussion_conversations").set({ updated_at: old.updated_at, resolved_at: old.resolved_at, resolved_by: old.resolved_by })
              .where("id", "=", winner.id).execute();
          }
          await trx.deleteFrom("core_discussion_reads").where("conversation_id", "=", old.id).execute();
          await trx.deleteFrom("core_discussion_conversations").where("id", "=", old.id).execute();
          return 1;
        });
      }
      const follows = await db.selectFrom("core_discussion_follows").selectAll()
        .where("source_module", "=", source.source_module).where("source_type", "=", source.source_type)
        .where("created_at", "<", since).orderBy("source_id").orderBy("user_id").limit(BATCH).execute();
      for (const follow of follows) {
        healed += await db.transaction().execute(async (trx) => {
          const old = await trx.selectFrom("core_discussion_follows").selectAll()
            .where("source_module", "=", follow.source_module).where("source_type", "=", follow.source_type)
            .where("source_id", "=", follow.source_id).where("user_id", "=", follow.user_id).where("created_at", "<", since)
            .forUpdate().executeTakeFirst();
          if (!old) return 0;
          // An explicit canonical choice wins; an automatic follow cannot undo an old mute.
          await trx.insertInto("core_discussion_follows").values({ ...old, source_module: module, source_type: type })
            .onConflict((oc) => oc.columns(["source_module", "source_type", "source_id", "user_id"]).doUpdateSet({
              reason: sql<"commented" | "mentioned" | "explicit" | "muted">`case when core_discussion_follows.reason in ('explicit', 'muted') then core_discussion_follows.reason
                when excluded.reason in ('explicit', 'muted') then excluded.reason else core_discussion_follows.reason end`,
              created_at: sql<Date>`least(core_discussion_follows.created_at, excluded.created_at)`,
            })).execute();
          await trx.deleteFrom("core_discussion_follows").where("source_module", "=", old.source_module).where("source_type", "=", old.source_type)
            .where("source_id", "=", old.source_id).where("user_id", "=", old.user_id).execute();
          return 1;
        });
      }
      if (rows.length < BATCH && follows.length < BATCH) break;
    }
  }
  if (healed) console.info(`[discussion heal] mended ${healed} rows`);
  return healed;
}

export function registerMovedConversationsHeal(): void {
  // SAYS-WHY: a person moved the record and that move is in its history; this only brings its conversation to the same place.
  registerHealPass({
    name: "core-discussion.heal-moved-conversations", module: "core-discussion",
    since: "2026-12-26T03:53:19Z",
    shim: "modules/core-discussion/src/heal-moved-conversations.ts",
    visit: ({ db, orgId, since }) => healMovedConversations(db as Kysely<CoreDiscussionDB>, orgId, since),
  });
}
