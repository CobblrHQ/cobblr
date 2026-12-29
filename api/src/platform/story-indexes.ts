// The indexes "what happened, and why" reads by, built without blocking anyone who is writing.
// BORN WITH: nothing (these are shared directory indexes, including for a fresh install).
import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { runExclusive } from "./exclusive.js";
import { notePassFailure } from "./pass-failures.js";

export const STORY_INDEXES = [
  { name: "notifications_story_origins_idx", create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS notifications_story_origins_idx ON notifications USING gin (origins)" },
  { name: "activity_log_chain_idx", create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_log_chain_idx ON activity_log (org_id, chain_id, occurred_at DESC, id DESC) WHERE chain_id IS NOT NULL" },
  { name: "notifications_chain_idx", create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS notifications_chain_idx ON notifications (org_id, user_id, chain_id, created_at DESC) WHERE chain_id IS NOT NULL" },
  { name: "activity_log_explained_subject_idx", create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_log_explained_subject_idx ON activity_log (org_id, module_name, entity_type, entity_id, (because->>'subject'), id DESC) WHERE action = 'explained'" },
  { name: "activity_log_story_record_idx", create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_log_story_record_idx ON activity_log (org_id, module_name, entity_type, entity_id, occurred_at DESC, id DESC)" },
  { name: "notifications_story_record_idx", create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS notifications_story_record_idx ON notifications (org_id, user_id, module_name, entity_type, entity_id, created_at DESC)" },
  { name: "activity_log_story_earlier_start_idx", create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_log_story_earlier_start_idx ON activity_log (org_id, (because->>'fromChain'), occurred_at DESC, id DESC) WHERE because->>'fromChain' IS NOT NULL" },
  { name: "activity_log_story_chains_idx", create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_log_story_chains_idx ON activity_log USING gin ((because->'chains'))" },
] as const;

export async function reconcileStoryIndexes(): Promise<void> {
  // SKIP-IF-BUSY OK: the other boot owns these idempotent index builds.
  await runExclusive("story.indexes", async () => {
    await meta.connection().execute(async (db) => {
      // A concurrent build blocks nobody while it waits for open transactions,
      // and giving up early leaves an invalid index until the next boot.
      await sql`set lock_timeout = '5min'`.execute(db);
      await sql`set statement_timeout = 0`.execute(db);
      try {
        for (const index of STORY_INDEXES) {
          try {
            const status = await sql<{ valid: boolean }>`select i.indisvalid as valid
              from pg_index i join pg_class c on c.oid = i.indexrelid
              join pg_namespace n on n.oid = c.relnamespace
              where c.relname = ${index.name} and n.nspname = current_schema()`.execute(db);
            if (status.rows[0]?.valid) continue;
            if (status.rows.length) await sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${index.name}`).execute(db);
            await sql.raw(index.create).execute(db);
          } catch (err) {
            notePassFailure("story-indexes", index.name, err);
          }
        }
      } finally {
        await sql`reset lock_timeout`.execute(db);
        await sql`reset statement_timeout`.execute(db);
      }
    });
  });
}
