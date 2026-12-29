import { randomUUID } from "node:crypto";
import { sql, type Kysely, type Selectable } from "kysely";
import { isActionRefusal, platform } from "@cobblr/platform-contract";
import { stockWrite } from "@cobblr/platform-contract/stock-write";
import { orderHappened } from "./history.js";
import { unitCostNow } from "@cobblr/platform-contract/stock-cost";
import type { SalesDB } from "./db.js";

type Draw = Selectable<SalesDB["sales_stock_draws"]>;
export type StockMoveKind = Draw["kind"];

/** Which way each kind goes: a draw and a reinstate take stock off the shelf,
 *  a cancel and a return put it back, an unreturn takes that back out. */
const PUTS_BACK: ReadonlySet<StockMoveKind> = new Set(["cancel", "return"]);

const EVENT: Record<StockMoveKind, string> = {
  draw: "sales.order.fulfilled",
  reinstate: "sales.order.fulfilled",
  cancel: "sales.order.cancelled",
  return: "sales.order.cancelled",
  unreturn: "sales.order.cancelled",
};
const WHY: Record<StockMoveKind, string> = { draw: "sale", reinstate: "sale-reinstated", cancel: "sale-cancelled", return: "sale-returned", unreturn: "sale-return-undone" };

/** What a return needs to finish itself once its stock is back. */
type ReturnAsk = { qty?: number; refund_amount?: number | null; reason?: string | null; created_by?: string | null; return_id?: string; return_qty?: number };

/** How much of the ask inventory did. Putting stock back always lands in full,
 *  so a repeat of the same key answers "already applied" and means all of it;
 *  taking stock off answers the amount the first ask took. Answers null when
 *  inventory refused: nothing moved. */
function movedBy(res: { ok?: boolean; delta?: number; skipped?: boolean; reason?: string } | null, qty: number): number | null {
  if (!res?.ok) return null;
  if (res.skipped) return res.reason === "operation already applied" ? qty : 0;
  return Math.abs(Number(res.delta ?? 0));
}

/** `refused` is inventory's own reason when it said no (the lot is on hold). */
interface Moved { moved: number; refused: Error | null }

async function finishDraw(db: Kysely<SalesDB>, orgId: string, userId: string | null, draw: Draw): Promise<Moved> {
  const qty = Number(draw.qty);
  const putsBack = PUTS_BACK.has(draw.kind);
  let refused: Error | null = null;
  let res: { ok?: boolean; delta?: number; skipped?: boolean; reason?: string } | null;
  try {
    res = await stockWrite({
      orgId, userId, entity: { kind: "inventory:part", id: draw.part_id },
      event: { name: EVENT[draw.kind] },
      args: {
        partId: draw.part_id, delta: putsBack ? qty : -qty, reason: `${WHY[draw.kind]}:${draw.order_id}`,
        // An undone return takes back exactly what it put, or nothing.
        ...(draw.kind === "unreturn" ? { exact: true } : {}),
        ...(putsBack ? { sourceKind: "sales:order", sourceId: draw.order_id } : {}),
      },
      // Keyed to this receipt, so asking again moves nothing: a key for taking off the shelf, an operation id for putting back.
      key: putsBack ? { operationId: draw.id } : { operationKey: draw.id, sourceKind: "sales:order", sourceId: draw.order_id },
    }) as typeof res;
  } catch (error) {
    // A refusal says no and moved nothing; anything else leaves the receipt for the next press.
    if (!isActionRefusal(error)) throw error;
    refused = error;
    res = { ok: false };
  }
  const answered = movedBy(res, qty);
  if (answered === null && draw.kind === "unreturn") {
    // Refused before anything moved: there is nothing to finish, and the receipt is not owed.
    await db.deleteFrom("sales_stock_draws").where("id", "=", draw.id).execute();
    return { moved: 0, refused };
  }
  const moved = answered ?? 0;
  const before = Number(draw.qty_before);
  const ask = (draw.ask ?? {}) as ReturnAsk;
  const afterCommit: Array<() => Promise<void>> = [];
  await platform().activity.transaction(orgId, db, async (trx, log) => {
    if (draw.kind === "draw" || draw.kind === "reinstate") {
      await trx.updateTable("sales_order_items")
        .set({ qty_fulfilled: String(before + moved), updated_at: new Date() })
        .where("id", "=", draw.line_id).where("order_id", "=", draw.order_id).execute();
    } else if (draw.kind === "cancel") {
      if (moved > 0) await trx.updateTable("sales_order_items")
        .set({ qty_fulfilled: String(Math.max(0, before - moved)), updated_at: new Date() })
        .where("id", "=", draw.line_id).where("order_id", "=", draw.order_id).execute();
    } else if (draw.kind === "return") {
      await trx.updateTable("sales_order_items")
        .set({ qty_returned: String(before + Number(ask.qty ?? 0)), updated_at: new Date() })
        .where("id", "=", draw.line_id).where("order_id", "=", draw.order_id).execute();
      await trx.insertInto("sales_returns").values({
        id: draw.id, order_id: draw.order_id, line_id: draw.line_id, qty: ask.qty ?? null, restocked: moved,
        refund_amount: ask.refund_amount ?? null, reason: ask.reason ?? null, created_by: ask.created_by ?? null,
      }).execute();
    } else if (moved > 0) {
      await trx.updateTable("sales_order_items")
        .set({ qty_returned: String(Math.max(0, before - Number(ask.return_qty ?? 0))), updated_at: new Date() })
        .where("id", "=", draw.line_id).where("order_id", "=", draw.order_id).execute();
      await trx.deleteFrom("sales_returns").where("id", "=", String(ask.return_id)).execute();
    }
    await trx.updateTable("sales_stock_draws").set({ completed: true, moved_qty: String(moved) }).where("id", "=", draw.id).execute();
    if (draw.kind === "draw" && moved > 0) await orderHappened(trx, orgId, draw.order_id, {
      kind: "stock", detail: { taken: [{ part_id: draw.part_id, qty: moved }] }, by_user: userId,
    }, afterCommit, log);
  });
  for (const publish of afterCommit) await publish();
  return { moved, refused };
}

export async function recoverStockDraws(db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string): Promise<void> {
  const pending = await db.selectFrom("sales_stock_draws").selectAll().where("order_id", "=", orderId).where("completed", "=", false).execute();
  for (const draw of pending) await finishDraw(db, orgId, userId, draw);
}

/** Save the receipt for one stock move, then ask inventory under its id. A
 *  lost reply or a failed write is finished by the next press under the order
 *  lock (recoverStockDraws), and nothing moves twice. Answers how much moved;
 *  an `unreturn` that inventory refused answers 0 and leaves nothing behind. */
export async function moveWithReceipt(
  db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string,
  line: { id: string; part_id: string }, kind: StockMoveKind, qty: number, qtyBefore: number, ask: ReturnAsk = {},
): Promise<Moved & { id: string }> {
  let unit: number | null;
  if (kind === "draw" || kind === "reinstate") unit = await unitCostNow(platform(), orgId, line.part_id, userId);
  else {
    const prior = await db.selectFrom("sales_stock_draws").select(["kind", "qty", "moved_qty", "unit_cost", "id"]).where("line_id", "=", line.id).where("completed", "=", true).execute();
    if (kind === "unreturn") {
      const returned = prior.find(p => p.id === ask.return_id);
      unit = returned?.unit_cost == null ? null : Number(returned.unit_cost);
    } else {
      let quantity = 0, cost = 0;
      for (const p of prior) {
        if (p.unit_cost == null) continue;
        const q = (PUTS_BACK.has(p.kind) ? -1 : 1) * Number(p.moved_qty ?? p.qty);
        quantity += q; cost += q * Number(p.unit_cost);
      }
      unit = quantity > 0 ? Math.max(0, cost / quantity) : null;
    }
  }
  const draw = { id: randomUUID(), order_id: orderId, line_id: line.id, part_id: line.part_id, qty_before: String(qtyBefore), qty: String(qty), completed: false, kind, ask, unit_cost: unit == null ? null : String(unit) };
  // Persist the key before crossing the module boundary.
  await db.insertInto("sales_stock_draws").values({ ...draw, ask: sql`${JSON.stringify(ask)}::jsonb` as never }).execute();
  return { ...(await finishDraw(db, orgId, userId, { ...draw, moved_qty: null, created_at: new Date() })), id: draw.id };
}

export async function drawStock(db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string, line: { id: string; part_id: string; qty_fulfilled: number }, qty: number): Promise<number> {
  const { moved, refused } = await moveWithReceipt(db, orgId, userId, orderId, line, "draw", qty, line.qty_fulfilled);
  // The receipt is closed at zero by now, so the next press on the order starts clean.
  if (refused) throw refused;
  return moved;
}
