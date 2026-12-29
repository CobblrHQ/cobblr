import { sql } from "kysely";
import { ActionRefusal } from "@cobblr/platform-contract";
import { registerStockCustodyWriter, type CustodyChange } from "@cobblr/platform-contract/stock-custody";
import type { Trx } from "./receipts.js";
import { countsOf, q4 } from "./counts.js";

/** Customer stock goes up only when something that left comes back: a move its
 *  receipt already took back, or a job that gives back what it consumed. More
 *  pieces from the customer are a line on a receipt. */
async function stockComingBack(trx: Trx, line: { id: string; qty_consumed: string | number }, change: CustodyChange): Promise<void> {
  if (change.sourceId) {
    const moves = await trx.selectFrom("customer_material_moves").select(["id", "qty", "undone_at", "stock_done"]).where("line_id", "=", line.id)
      .where((eb) => eb.or([eb(sql<string>`id::text`, "=", change.sourceId!), eb("stock_source_id", "=", change.sourceId!)])).execute();
    const takenBack = moves.filter((m) => m.undone_at !== null && !m.stock_done && (!change.operationId || m.id === change.operationId));
    if (takenBack.some((m) => change.delta <= Number(m.qty))) return;
    const consumed = moves.filter((m) => m.undone_at === null);
    if (change.sourceKind === "allocation" && !change.operationId && consumed.length && q4(consumed.reduce((n, m) => n + Number(m.qty), 0)) === q4(change.delta)) {
      await trx.updateTable("customer_material_moves").set({ undone_at: new Date(), stock_done: true }).where("id", "in", consumed.map((m) => m.id)).execute();
      await trx.updateTable("customer_material_lines").set({ qty_consumed: q4(Number(line.qty_consumed) - change.delta), updated_at: new Date() }).where("id", "=", line.id).execute();
      return;
    }
  }
  throw new ActionRefusal("Record more customer stock arriving on its custody receipt.");
}

export function registerCustodyWriter(): void {
  registerStockCustodyWriter(async (change) => {
    const trx = change.trx as Trx;
    const lineId = change.ownerRef?.startsWith("customer-material:line:") ? change.ownerRef.slice("customer-material:line:".length) : null;
    if (!lineId) throw new ActionRefusal("Customer stock needs its custody receipt.");
    const line = await trx.selectFrom("customer_material_lines").selectAll().where("id", "=", lineId).forUpdate().executeTakeFirst();
    if (!line || line.stock_part_id !== change.partId) throw new ActionRefusal("Customer stock needs its custody receipt.");
    if (change.sourceKind === "customer-material:move" && change.sourceId) {
      const move = await trx.selectFrom("customer_material_moves").select(["id", "qty", "undone_at"]).where("id", "=", change.sourceId).where("line_id", "=", line.id).executeTakeFirst();
      if (move && !move.undone_at && change.operationKey === move.id && change.delta === -Number(move.qty)) return;
    }
    if (change.sourceKind === "customer-material:import" && change.sourceId) {
      const op = await trx.selectFrom("customer_material_import_operations").select(["id", "delta"]).where("id", "=", change.sourceId).where("line_id", "=", line.id).executeTakeFirst();
      if (op && change.operationId === op.id && change.delta === Number(op.delta)) return;
    }
    if (change.delta > 0) return stockComingBack(trx, line, change);
    if (change.sourceKind !== "allocation" || !change.sourceId) throw new ActionRefusal("Record customer stock leaving on its custody receipt or confirmed job.");
    const qty = -change.delta;
    const c = countsOf(line);
    if (qty > c.to_do) throw new ActionRefusal("Only unprocessed pieces still here can be consumed on the job.");
    // check-then-insert: the line is held FOR UPDATE above, and inventory changes this stock once per operation.
    await trx.insertInto("customer_material_moves").values({ line_id: line.id, kind: "consumed", qty, reason: "Consumed on customer job", operation: line.operation, return_id: null, report_key: null, stock_done: true, stock_source_id: change.sourceId, undone_at: null, by_user: null }).execute();
    await trx.updateTable("customer_material_lines").set({ qty_consumed: q4(c.consumed + qty), updated_at: new Date() }).where("id", "=", line.id).execute();
  });
}
