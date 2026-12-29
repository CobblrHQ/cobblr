// The Kysely store behind stops.ts: the builds_stops table (0026).
import { sql, type Kysely } from "kysely";
import type { BuildsDB } from "./db.js";
import type { StopRow, StopStore } from "./stops.js";

const COLS = ["id", "build_id", "why", "until_date", "who_may_lift", "stopped_by", "stopped_at", "lifted_at", "lifted_by", "lifted_note"] as const;
const day = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const tidy = (r: Record<string, unknown> | undefined): StopRow | null => (r ? ({ ...r, until_date: day(r.until_date) } as unknown as StopRow) : null);

export function kyselyStopStore(db: Kysely<BuildsDB>): StopStore {
  const select = () => sql<string>`to_char(until_date, 'YYYY-MM-DD')`.as("until_date");
  const cols = COLS.filter((c) => c !== "until_date");
  return {
    inForce: async (buildId, today) =>
      tidy(await db.selectFrom("builds_stops").select(cols).select(select()).where("build_id", "=", buildId).where("lifted_at", "is", null).where((eb) => eb.or([eb("until_date", "is", null), eb("until_date", ">", today)])).executeTakeFirst() as Record<string, unknown> | undefined),
    expire: async (buildId, today, at) => {
      await db.updateTable("builds_stops").set({ lifted_at: at, lifted_note: "It ran out on its day." }).where("build_id", "=", buildId).where("lifted_at", "is", null).where("until_date", "<=", today).execute();
    },
    insert: async (row) =>
      tidy(
        (await db
          .insertInto("builds_stops")
          .values({ build_id: row.build_id, why: row.why, until_date: row.until_date, who_may_lift: row.who_may_lift, stopped_by: row.stopped_by, stopped_at: row.at })
          .onConflict((oc) => oc.column("build_id").where("lifted_at", "is", null).doNothing())
          .returning([...cols, select()])
          .executeTakeFirst()) as Record<string, unknown> | undefined,
      ),
    lift: async (id, by) =>
      tidy(
        (await db
          .updateTable("builds_stops")
          .set({ lifted_at: by.at, lifted_by: by.user, lifted_note: by.note })
          .where("id", "=", id)
          .where("lifted_at", "is", null)
          .returning([...cols, select()])
          .executeTakeFirst()) as Record<string, unknown> | undefined,
      ),
  };
}
