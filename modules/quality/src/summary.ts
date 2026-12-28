// The Quality page's figures.

import { sql, type Kysely } from "kysely";
import type { QualityDB } from "./db.js";

export interface Summary {
  days: number;
  /** Work checked for the first time, and how much of it passed. The yield is
   *  null when nothing was checked: 0% and "nothing to say" are not the same. */
  first_pass: { inspected: number; passed: number; yield: number | null };
  /** Reports opened in the window, by cause, most first. Null: no cause yet. */
  causes: { cause: string | null; count: number }[];
  ncrs_open: number;
  holds_open: number;
}

export async function summary(db: Kysely<QualityDB>, days: number): Promise<Summary> {
  const since = sql<Date>`now() - make_interval(days => ${days})`;
  const first = await db
    .selectFrom("quality_inspections")
    .select([sql<string>`count(*)`.as("inspected"), sql<string>`count(*) filter (where result = 'pass')`.as("passed")])
    .where("reinspection", "=", false)
    .where("created_at", ">=", since)
    .executeTakeFirstOrThrow();
  // "Gun set too low" and "gun set too low " are one cause.
  const causes = await db
    .selectFrom("quality_ncrs")
    .select([sql<string | null>`min(nullif(btrim(cause), ''))`.as("cause"), sql<string>`count(*)`.as("count")])
    .where("created_at", ">=", since)
    .groupBy(sql`lower(nullif(btrim(cause), ''))`)
    .orderBy(sql`count(*)`, "desc")
    .orderBy("cause")
    .execute();
  const open = await db.selectFrom("quality_ncrs").select(sql<string>`count(*)`.as("n")).where("status", "<>", "closed").executeTakeFirstOrThrow();
  const held = await db.selectFrom("quality_holds").select(sql<string>`count(*)`.as("n")).where("status", "=", "held").executeTakeFirstOrThrow();
  const inspected = Number(first.inspected);
  const passed = Number(first.passed);
  return { days, first_pass: { inspected, passed, yield: inspected ? passed / inspected : null }, causes: causes.map((c) => ({ cause: c.cause, count: Number(c.count) })), ncrs_open: Number(open.n), holds_open: Number(held.n) };
}
