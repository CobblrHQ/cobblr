import type { Kysely } from "kysely";
import { z } from "zod";
import type { BuildsDB } from "./db.js";

export const EstimateMarkup = z.object({ markup_pct: z.number().finite().min(0).max(10000) });
export async function estimateMarkup(db: Kysely<BuildsDB>) {
  const row = await db.selectFrom("builds_floor_settings").select("markup_pct").where("id", "=", 1).executeTakeFirst();
  return { markup_pct: Number(row?.markup_pct ?? 0) };
}
export async function saveEstimateMarkup(db: Kysely<BuildsDB>, input: z.infer<typeof EstimateMarkup>) {
  const { markup_pct } = EstimateMarkup.parse(input);
  await db.insertInto("builds_floor_settings").values({ id: 1, markup_pct: String(markup_pct) }).onConflict((c) => c.column("id").doUpdateSet({ markup_pct: String(markup_pct), updated_at: new Date() })).execute();
  return { markup_pct };
}
