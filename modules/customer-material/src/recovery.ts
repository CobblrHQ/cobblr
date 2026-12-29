import { platform } from "@cobblr/platform-contract";
import type { Db } from "./db.js";
import { finishDeletions, settleStock, stockLines } from "./stock.js";
import { finishImports } from "./cutover.js";

// PERMANENT RECONCILE: committed custody tasks survive a lost process.
// BORN WITH: receiveParts creates stock and moves through withReceipt.
export function registerRecoverySweep(): void {
  // SAYS-WHY: finishes counts and stock a saved receipt already asked for; stockWrite keeps each stock change in the part's own history.
  platform().sweeps.register({
    name: "customer-material.recover-stock", module: "customer-material",
    everyMs: 30 * 60_000, firstAfterMs: 60_000,
    everyWorkspace: "Durable stock tasks must finish even when nobody opens a receipt.",
    onEnable: async () => {},
    async visit({ orgId, db: tenant }) {
      const db = tenant as Db;
      await finishDeletions(db, orgId);
      const imports = await db.selectFrom("customer_material_import_operations").select("receipt_id").execute();
      const stock = await db.selectFrom("customer_material_lines as l")
        .leftJoin("customer_material_moves as m", "m.line_id", "l.id").select("l.receipt_id")
        .where((eb) => eb.or([eb("l.stock_part_id", "is", null), eb("m.stock_done", "=", false)])).execute();
      let failure: unknown;
      for (const id of new Set([...imports, ...stock].map((r) => r.receipt_id))) {
        try {
          await platform().exclusive.serial(`customer-material:${orgId}:${id}`, async () => {
            await finishImports(db, orgId, null, id);
            await stockLines(db, orgId, null, id);
            await settleStock(db, orgId, null, id);
          });
        } catch (error) {
          platform().health.notePassFailure("customer-material.recover-stock", orgId, error);
          failure = error;
        }
      }
      if (failure) throw failure;
    },
  });
}
