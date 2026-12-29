// The Kysely store behind problems.ts: the machines_problems table (0011).
import { sql, type Kysely } from "kysely";
import type { MachinesDB } from "./db.js";
import type { ProblemRow, ProblemStore } from "./problems.js";

const COLS = ["id", "machine_id", "words", "since", "reported_by", "reported_by_name", "cleared_at", "cleared_by", "what_was_done", "despite", "restored_at", "carried_from"] as const;

export function kyselyProblemStore(db: Kysely<MachinesDB>): ProblemStore {
  return {
    openOf: async (machineId) => ((await db.selectFrom("machines_problems").select(COLS).where("machine_id", "=", machineId).where("cleared_at", "is", null).executeTakeFirst()) as ProblemRow | undefined) ?? null,
    insert: async (row) =>
      ((await db
        .insertInto("machines_problems")
        .values({ machine_id: row.machine_id, words: row.words, since: row.since, reported_by: row.reported_by, reported_by_name: row.reported_by_name ?? null, carried_from: row.carried_from ?? null })
        .onConflict((oc) => oc.column("machine_id").where("cleared_at", "is", null).doNothing())
        .returning(COLS)
        .executeTakeFirst()) as ProblemRow | undefined) ?? null,
    clearOpen: async (machineId, by) =>
      ((await db
        .updateTable("machines_problems")
        .set({ cleared_at: by.at, cleared_by: by.user, what_was_done: by.what })
        .where("machine_id", "=", machineId)
        .where("id", "=", by.problemId)
        .where("cleared_at", "is", null)
        .returning(COLS)
        .executeTakeFirst()) as ProblemRow | undefined) ?? null,
    lastCleared: async (machineId) =>
      ((await db.selectFrom("machines_problems").select(COLS).where("machine_id", "=", machineId).where("cleared_at", "is not", null).orderBy("cleared_at", "desc").limit(1).executeTakeFirst()) as ProblemRow | undefined) ?? null,
    reopen: async (id, at) => {
      try {
        return ((await db
          .updateTable("machines_problems")
          .set({ cleared_at: null, cleared_by: null, what_was_done: null, restored_at: at })
          .where("id", "=", id)
          .where("cleared_at", "is not", null)
          .where(sql<boolean>`not exists (select 1 from machines_problems newer where newer.machine_id = machines_problems.machine_id and newer.id <> machines_problems.id and newer.since >= machines_problems.since)`)
          .returning(COLS)
          .executeTakeFirst()) as ProblemRow | undefined) ?? null;
      } catch (e) {
        // Another problem was reported in the meantime: the one-open index refuses the second.
        if ((e as { code?: string }).code === "23505") return null;
        throw e;
      }
    },
    addDespite: async (id, entry) =>
      ((await db
        .updateTable("machines_problems")
        .set({ despite: sql`despite || ${JSON.stringify([entry])}::jsonb` as never })
        .where("id", "=", id)
        .where("cleared_at", "is", null)
        .returning(COLS)
        .executeTakeFirst()) as ProblemRow | undefined) ?? null,
  };
}
