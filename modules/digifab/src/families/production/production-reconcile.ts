// PERMANENT RECONCILE: prepared attempts and finished evidence survive a lost bridge response or workspace restart.
// BORN WITH: prepareProductionStation stages and syncProductionAttempt projects and acknowledges each attempt.
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { mintProductionUnit } from "./production-records.js";
import { stageProductionAttempt, syncProductionAttempt } from "./production-actions.js";
export async function reconcileProductionTests(db: Kysely<DigifabDB>, orgId: string) {
 const pending = await db.selectFrom("digifab_test_delivery").selectAll().where("acknowledged", "=", false).orderBy("updated_at", "asc").limit(20).execute();
 for (const delivery of pending) {
  try {
   if (!delivery.staged) await stageProductionAttempt(db, orgId, delivery.run_id);
   const run = await db.selectFrom("digifab_test_runs").selectAll().where("id", "=", delivery.run_id).executeTakeFirstOrThrow();
   if (run.result) await syncProductionAttempt(db, orgId, delivery.run_id);
   else if (run.bridge_connection_id) {
    const driver = await platform().devices.getDriver(orgId, run.bridge_connection_id);
    if (driver && "productionRequest" in driver && typeof driver.productionRequest === "function") {
     const state = await driver.productionRequest("read", { workspace_id: orgId }) as { attempts: Array<{ id: string; status: string }> };
     if (state.attempts.some(a => a.id === run.id && a.status === "finished")) await syncProductionAttempt(db, orgId, run.id);
    }
   }
   await db.updateTable("digifab_test_delivery").set({ last_error: null, updated_at: new Date() }).where("run_id", "=", delivery.run_id).execute();
  } catch (error) {
   platform().health.notePassFailure("digifab.production-test-sync", orgId, error);
   await db.updateTable("digifab_test_delivery").set({ last_error: error instanceof Error ? error.message : "Reconnect this station to sync its evidence.", updated_at: new Date() }).where("run_id", "=", delivery.run_id).execute();
  }
 }
 return { found: pending.length, settled: pending.length === 0 };
}
let registered = false;
export function registerProductionReconcile() {
 if (registered) return; registered = true;
 // SAYS-WHY: finishes making the unit a person already asked for, under the serial saved then.
 platform().sweeps.register(narrowSweep({ name: "digifab.unit-allocation", module: "digifab", everyMs: 30_000,
  visit: async ({ orgId, db }) => { await recoverUnitAllocations(db as Kysely<DigifabDB>, orgId); },
 }, async ({ db }) => !!await (db as Kysely<DigifabDB>).selectFrom("digifab_test_unit_intents").select("request_key").where("delivered", "=", false).limit(1).executeTakeFirst()));
 // SAYS-WHY: production-actions.ts syncProductionAttempt logs the saved verdict, then native writers project it; delivery markers only acknowledge that evidence.
 platform().sweeps.register(narrowSweep({ name: "digifab.production-test-sync", module: "digifab", everyMs: 30_000, firstAfterMs: 30_000, visit: async ({ orgId, db }) => { await reconcileProductionTests(db as Kysely<DigifabDB>, orgId); } }, hasProductionWork));
}

export async function hasProductionWork({ db }: { db: unknown }): Promise<boolean> {
  return !!await (db as Kysely<DigifabDB>).selectFrom("digifab_test_delivery").select("run_id")
    .where("acknowledged", "=", false).limit(1).executeTakeFirst();
}

// PERMANENT RECONCILE: allocation commits before stock creation and pairing.
// BORN WITH: mintProductionUnit records the allocation and acknowledges its delivery.
export async function recoverUnitAllocations(db: Kysely<DigifabDB>, orgId: string): Promise<void> {
 let cursor: string | null = null;
 for (;;) {
  let query = db.selectFrom("digifab_test_unit_intents").selectAll().where("delivered", "=", false).orderBy("request_key").limit(100);
  if (cursor !== null) query = query.where("request_key", ">", cursor);
  const rows = await query.execute();
  for (const row of rows) {
   try { await mintProductionUnit(db, orgId, row.user_id, row.input); }
   catch (error) { platform().health.notePassFailure("digifab.unit-allocation", `${orgId}:${row.request_key}`, error); }
  }
  if (rows.length < 100) return;
  cursor = rows[rows.length - 1]!.request_key;
 }
}
