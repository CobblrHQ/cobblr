import { keepEvent } from "@cobblr/platform-contract/event-outbox";
// What became of the parts: processed, scrapped, missing. Reported from the
// receipt, by the assistant, or by a wire from whatever runs the floor.

import { platform, type ActivityLogParams } from "@cobblr/platform-contract";
import type { Db } from "./db.js";
import { countsOf, q4, refusalFor } from "./counts.js";
import { refOf, withReceipt, type Trx } from "./receipts.js";
import { Refused } from "./refused.js";

export interface WorkReport {
  line_id?: string | null;
  /** Or by the job the parts are on, for a floor that knows jobs, not lines. */
  job_kind?: string | null;
  job_id?: string | null;
  processed?: number;
  scrapped?: number;
  short?: number;
  reason?: string | null;
  operation?: string | null;
  /** The reporter's own key: the same report twice counts once. */
  key?: string | null;
}

const COLUMN = { processed: "qty_processed", scrapped: "qty_scrapped", short: "qty_short", consumed: "qty_consumed", returned: "qty_returned" } as const;

async function lineFor(db: Db, r: WorkReport) {
  if (r.line_id) return db.selectFrom("customer_material_lines").select(["id", "receipt_id"]).where("id", "=", r.line_id).executeTakeFirst();
  if (!r.job_id) throw new Refused("which_line", "Say which line, or which job, the count is for.", 400);
  let q = db.selectFrom("customer_material_lines").select(["id", "receipt_id"]).where("job_id", "=", r.job_id);
  if (r.job_kind) q = q.where("job_kind", "=", r.job_kind);
  const on = await q.limit(2).execute();
  if (on.length > 1) throw new Refused("which_line", "Two lines are on that job. Say which one the count is for.");
  return on[0];
}

export async function reportWork(db: Db, orgId: string, userId: string | null, r: WorkReport): Promise<{ receipt_id: string; line_id: string; move_ids: string[]; repeated: boolean; summary: string }> {
  const target = await lineFor(db, r);
  if (!target) throw new Refused("not_found", "No customer parts are on that line or job.", 404);
  const adds = (["processed", "scrapped", "short"] as const).map((kind) => ({ kind, qty: q4(r[kind] ?? 0) })).filter((a) => a.qty !== 0);
  if (adds.some((a) => a.kind !== "processed") && !r.reason?.trim()) {
    throw new Refused("say_why", "Say why the pieces were scrapped or are missing: the customer is told.", 400);
  }
  const done = await withReceipt(db, orgId, userId, target.receipt_id, () =>
    platform().activity.transaction(orgId, db, async (trx: Trx, log: (p: ActivityLogParams) => Promise<void>) => {
      const line = await trx.selectFrom("customer_material_lines").selectAll().where("id", "=", target.id).forUpdate().executeTakeFirst();
      if (!line) throw new Refused("not_found", "That line is not on a receipt any more.", 404);
      const what = line.part_number ?? line.description;
      if (r.key) {
        const had = await trx.selectFrom("customer_material_moves").select("id").where("line_id", "=", line.id).where("report_key", "=", r.key).execute();
        if (had.length) return { ids: had.map((m) => m.id), repeated: true, what, line };
      }
      const no = refusalFor(countsOf(line), r, what);
      if (no) throw new Refused("does_not_add_up", no);
      const ids: string[] = [];
      for (const a of adds) {
        // check-then-insert: the line is locked above, and every report takes that lock before it looks for its key.
        const m = await trx.insertInto("customer_material_moves").values({
          line_id: line.id, kind: a.kind, qty: a.qty, reason: a.kind === "processed" ? null : r.reason!.trim().slice(0, 1000), operation: r.operation ?? line.operation,
          return_id: null, report_key: r.key ?? null, stock_done: a.kind === "processed", undone_at: null, by_user: userId,
        }).returning("id").executeTakeFirstOrThrow();
        ids.push(m.id);
      }
      await trx.updateTable("customer_material_lines").set({
        ...Object.fromEntries(adds.map((a) => [COLUMN[a.kind], q4(Number(line[COLUMN[a.kind]]) + a.qty)])),
        ...(r.operation ? { operation: r.operation } : {}), updated_at: new Date(),
      }).where("id", "=", line.id).execute();
      await log({ orgId, userId, action: "receipt_work_recorded", ref: refOf(line.receipt_id), diff: { line: what, ...Object.fromEntries(adds.map((a) => [a.kind, a.qty])), reason: r.reason ?? null, operation: r.operation ?? null } });
      await keepEvent(trx, `customer-material:${target.receipt_id}`, "customer-material.work.recorded", { orgId, receiptId: target.receipt_id, lineId: target.id, processed: r.processed ?? 0, scrapped: r.scrapped ?? 0, short: r.short ?? 0, reason: r.reason ?? null });
      return { ids, repeated: false, what, line };
    }));
  return { receipt_id: target.receipt_id, line_id: target.id, move_ids: done.ids, repeated: done.repeated, summary: "Recorded work on customer parts." };
}

/** Take a report, or a whole shipment, back. */
export async function undoMoves(db: Db, orgId: string, userId: string | null, by: { move_ids: string[] } | { return_id: string }): Promise<{ undone: number }> {
  const pick = async (d: Db) => {
    let q = d.selectFrom("customer_material_moves as m").innerJoin("customer_material_lines as l", "l.id", "m.line_id")
      .select(["m.id", "m.line_id", "m.kind", "m.qty", "m.qty_unprocessed", "m.stock_done", "m.return_id", "l.receipt_id"]).where("m.undone_at", "is", null);
    q = "return_id" in by ? q.where("m.return_id", "=", by.return_id) : q.where("m.id", "in", by.move_ids);
    return q.execute();
  };
  if ("move_ids" in by && !by.move_ids.length) return { undone: 0 };
  const first = (await pick(db))[0];
  if (!first) return { undone: 0 };
  return withReceipt(db, orgId, userId, first.receipt_id, () =>
    platform().activity.transaction(orgId, db, async (trx: Trx, log: (p: ActivityLogParams) => Promise<void>) => {
      const moves = await pick(trx);
      if (moves.some((m) => m.receipt_id !== first.receipt_id)) throw new Refused("two_receipts", "Those counts are on different receipts.", 400);
      if ("move_ids" in by && moves.some((m) => m.return_id)) throw new Refused("in_a_shipment", "Those went out in a shipment. Undo the shipment instead.");
      for (const m of moves) {
        const line = await trx.selectFrom("customer_material_lines").selectAll().where("id", "=", m.line_id).forUpdate().executeTakeFirstOrThrow();
        const next = q4(Number(line[COLUMN[m.kind]]) - Number(m.qty));
        if (m.kind === "processed" && next < Math.max(Number(line.qty_invoiced), Number(line.qty_returned) - Number(line.qty_returned_unprocessed ?? 0))) {
          throw new Refused("already_invoiced", `Some of ${line.part_number ?? line.description} are already invoiced or returned as processed, so that count stays.`);
        }
        await trx.updateTable("customer_material_lines").set({ [COLUMN[m.kind]]: next, ...(m.kind === "returned" ? { qty_returned_unprocessed: q4(Number(line.qty_returned_unprocessed ?? 0) - Number(m.qty_unprocessed)) } : {}), updated_at: new Date() }).where("id", "=", m.line_id).execute();
        // What had left the shelf goes back on it; what never left has nothing to put back.
        await trx.updateTable("customer_material_moves").set({ undone_at: new Date(), stock_done: m.kind === "processed" || !m.stock_done, return_id: null, report_key: null }).where("id", "=", m.id).execute();
      }
      if ("return_id" in by) await trx.deleteFrom("customer_material_returns").where("id", "=", by.return_id).execute();
      await log({ orgId, userId, action: "receipt_work_undone", ref: refOf(first.receipt_id), diff: { undone: moves.map((m) => ({ kind: m.kind, qty: Number(m.qty) })) } });
      return { undone: moves.length };
    }));
}
