import { ActionRefusal } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import type { BuildsDB } from "./db.js";

export interface CostRate { id: string; work_centre: string; effective_on: string; labour_rate: number; machine_rate: number; setup_rate: number | null }
export const centreKey = (name: string): string => name.trim().toLowerCase();

/** One work centre's history, or every centre's when none is named: a list of centres asks once, never once a row. */
export async function costRates(db: Kysely<BuildsDB>, centre: string | null): Promise<CostRate[]> {
  const rows = await db.selectFrom("builds_work_centre_rates").selectAll().select(sql<string>`to_char(effective_on, 'YYYY-MM-DD')`.as("effective_on"))
    .$if(centre !== null, (q) => q.where("work_centre", "=", centreKey(centre!))).orderBy("builds_work_centre_rates.effective_on", "desc").orderBy("created_at", "desc").orderBy("id").execute();
  return rows.map((r) => ({ id: r.id, work_centre: r.work_centre, effective_on: r.effective_on, labour_rate: Number(r.labour_rate), machine_rate: Number(r.machine_rate), setup_rate: r.setup_rate === null ? null : Number(r.setup_rate) }));
}

export async function rateOn(db: Kysely<BuildsDB>, centre: string | null, on: string, lock = false): Promise<CostRate | null> {
  if (!centre) return null;
  let q = db.selectFrom("builds_work_centre_rates").selectAll().select(sql<string>`to_char(effective_on, 'YYYY-MM-DD')`.as("effective_on"))
    .where("work_centre", "=", centreKey(centre)).where("effective_on", "<=", on).orderBy("builds_work_centre_rates.effective_on", "desc").orderBy("created_at", "desc").orderBy("id").limit(1);
  if (lock) q = q.forShare();
  const r = await q.executeTakeFirst();
  return r ? { id: r.id, work_centre: r.work_centre, effective_on: r.effective_on, labour_rate: Number(r.labour_rate), machine_rate: Number(r.machine_rate), setup_rate: r.setup_rate === null ? null : Number(r.setup_rate) } : null;
}

export async function saveCostRate(db: Kysely<BuildsDB>, rate: Omit<CostRate, "id">): Promise<CostRate & { created: boolean }> {
  return db.transaction().execute(async (trx) => {
    const key = centreKey(rate.work_centre);
    await sql`select pg_advisory_xact_lock(hashtextextended(${`builds:rate:${key}`}, 0))`.execute(trx);
    const last = (await costRates(trx, key)).find((r) => r.effective_on === rate.effective_on);
    if (last && last.labour_rate === rate.labour_rate && last.machine_rate === rate.machine_rate && last.setup_rate === rate.setup_rate) return { ...last, created: false };
    const row = await trx.insertInto("builds_work_centre_rates").values({ work_centre: key, effective_on: rate.effective_on, labour_rate: String(rate.labour_rate), machine_rate: String(rate.machine_rate), setup_rate: rate.setup_rate === null ? null : String(rate.setup_rate) }).returning("id").executeTakeFirstOrThrow();
    return { ...rate, work_centre: key, id: row.id, created: true };
  });
}

export async function undoCostRate(db: Kysely<BuildsDB>, id: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const named = await trx.selectFrom("builds_work_centre_rates").select("work_centre").where("id", "=", id).executeTakeFirst();
    if (!named) throw new ActionRefusal("That rate was already taken back.");
    await sql`select pg_advisory_xact_lock(hashtextextended(${`builds:rate:${named.work_centre}`}, 0))`.execute(trx);
    const rate = await trx.selectFrom("builds_work_centre_rates").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!rate) throw new ActionRefusal("That rate was already taken back.");
    const history = await costRates(trx, rate.work_centre);
    const saved = history.find((r) => r.id === id)!;
    if (history.find((r) => r.effective_on === saved.effective_on)?.id !== id) throw new ActionRefusal("Somebody changed that rate since. Keep their change or add a dated correction.");
    const used = await trx.selectFrom("builds_operations").select("id").where(sql<string>`cost_rate->>'id'`, "=", id).limit(1).executeTakeFirst();
    if (used) throw new ActionRefusal("A released job keeps this rate. Add a dated rate to correct the next jobs.");
    await trx.deleteFrom("builds_work_centre_rates").where("id", "=", id).execute();
  });
}

export async function freezeJobRates(db: Kysely<BuildsDB>, job: string, on: string): Promise<void> {
  const ops = await db.selectFrom("builds_operations").select(["id", "work_centre"]).where("planned_id", "=", job).execute();
  for (const op of ops) {
    const rate = await rateOn(db, op.work_centre, on, true);
    await db.updateTable("builds_operations").set({ cost_rate: rate ? sql`${JSON.stringify(rate)}::jsonb` : null }).where("id", "=", op.id).execute();
  }
}

export async function freezeJobRatesForAddedStep(db: Kysely<BuildsDB>, operation: string, centre: string | null, on: string): Promise<void> {
  const rate = await rateOn(db, centre, on, true);
  await db.updateTable("builds_operations").set({ cost_rate: rate ? sql`${JSON.stringify(rate)}::jsonb` : null }).where("id", "=", operation).execute();
}

export function costOfTime(rate: CostRate, minutes: { setup: number; labor: number; machine: number }): { labour: number; burden: number } {
  return {
    labour: (minutes.setup * (rate.setup_rate ?? rate.labour_rate) + (minutes.labor || minutes.machine) * rate.labour_rate) / 60,
    burden: (minutes.machine || minutes.labor) * rate.machine_rate / 60,
  };
}
