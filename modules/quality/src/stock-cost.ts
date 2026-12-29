import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { QualityDB } from "./db.js";

export const STOCK_COST_EVENT = "quality.stock.cost_changed";

/** Send what is marked: one report just completed, or every one whose retry is due. */
export async function tellStockCosts(db: Kysely<QualityDB>, orgId: string, ncrId?: string): Promise<void> {
  try {
    let q = db.selectFrom("quality_stock_cost_outbox").select("ncr_id").where((e) => e("told_seq", "<", e.ref("seq"))).orderBy("next_attempt_at").limit(50);
    q = ncrId ? q.where("ncr_id", "=", ncrId) : q.where("next_attempt_at", "<=", new Date());
    for (const { ncr_id } of await q.execute()) {
      // SKIP-IF-BUSY OK: another sender has this report; a decision it did not read leaves it marked, and the sweep sends it.
      await platform().exclusive.run(`quality:cost:${orgId}:${ncr_id}`, async () => {
        const row = await db.selectFrom("quality_stock_cost_outbox").selectAll().where("ncr_id", "=", ncr_id).where((e) => e("told_seq", "<", e.ref("seq"))).executeTakeFirst();
        if (!row) return;
        const mine = () => db.updateTable("quality_stock_cost_outbox").where("ncr_id", "=", ncr_id).where("seq", "=", row.seq);
        try {
          const state = { orgId, ncrId: ncr_id, rev: Number(row.seq), costs: row.costs };
          const completed = [...row.completed];
          await platform().events.emit(STOCK_COST_EVENT, state, {
            id: `${ncr_id}:${row.seq}`, completed,
            acknowledge: async (key) => {
              completed.push(key);
              await mine().set({ completed: sql`${JSON.stringify(completed)}::jsonb` }).execute();
            },
            refused: async () => {},
          });
          await mine().set({ told_seq: row.seq, last_error: null }).execute();
        // pass-catch: the failure is kept on the report's row, which the sweep sends again.
        } catch (err) {
          await mine().set({ last_error: (err as Error).message.slice(0, 1000), attempts: sql`attempts + 1`, next_attempt_at: sql`now() + least(interval '1 minute' * power(2, least(attempts, 9)), interval '6 hours')` }).execute();
        }
      });
    }
  // pass-catch: the decision is recorded; telling the books must not fail it, and the sweep sends the mark.
  } catch (err) {
    console.warn(`[quality] a report's stock cost could not be told yet: ${(err as Error).message}`);
  }
}

export async function hasStockCostsToTell({ db }: { db: unknown }): Promise<boolean> {
  return !!(await (db as Kysely<QualityDB>).selectFrom("quality_stock_cost_outbox").select("ncr_id").where((e) => e("told_seq", "<", e.ref("seq"))).limit(1).executeTakeFirst());
}

export function registerStockCostSweep(): void {
  // SAYS-WHY: only tells the books what already happened here; no record of this module changes.
  platform().sweeps.register(narrowSweep({
    name: "quality.stock-cost", module: "quality", everyMs: 60_000,
    visit: async ({ orgId, db }) => { await tellStockCosts(db as Kysely<QualityDB>, orgId); },
  }, hasStockCostsToTell));
}
