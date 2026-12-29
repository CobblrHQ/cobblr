import { outboxTime, withOutboxTime } from "@cobblr/platform-contract/outbox-time";
// Telling whoever keeps the books what an order's money came to.
//
// The database marks an order in sales_money_outbox in the same commit as the
// change (0020), so a crash between the two loses nothing. This sends the
// marked orders: right after the change, and from a sweep when that failed.
// The event is the order's whole money state, never a step, so a recipient that
// brings its books to it is right however often, or how late, it hears it.

import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { fieldCurrency, roundMoneyAmount } from "@cobblr/platform-contract/money";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { moneyOfOrders } from "./returns.js";
import type { SalesDB } from "./db.js";
import type { ORDER_MONEY_KEYS } from "./order-money-keys.js";

export type OrderMoneyEvent = Record<(typeof ORDER_MONEY_KEYS)[number], unknown> & { orgId: string; orderId: string };

export function invoiceCandidates<L extends { line_id?: string; description: string; price: number | null }>(lines: readonly L[] | undefined, r: { line_id: string | null; description: string | null }): Array<{ index: number; line: L }> {
  if (!r.line_id) return [];
  const indexed = (lines ?? []).map((line, index) => ({ line, index }));
  const own = indexed.filter(({ line }) => line.line_id === r.line_id);
  if (own.length) return own;
  const old = indexed.filter(({ line }) => line.line_id === undefined);
  if (old.length <= 1) return old;
  return old.filter(({ line }) => line.description === (r.description || "Item"));
}

export function invoicedLine<L extends { line_id?: string; description: string; price: number | null }>(lines: readonly L[] | undefined, r: { line_id: string | null; description: string | null; invoice_line_index?: number | null }): L | undefined {
  const candidates = invoiceCandidates(lines, r);
  if (r.invoice_line_index != null) return candidates.find((c) => c.index === r.invoice_line_index)?.line;
  return candidates.length && candidates.every((c) => c.line.price === candidates[0]!.line.price) ? candidates[0]!.line : undefined;
}

export async function returnInvoiceChoices(db: Kysely<SalesDB>, orderId: string) {
  const doc = await db.selectFrom("sales_order_documents").select("snapshot").where("order_id", "=", orderId).where("kind", "=", "invoice").executeTakeFirst();
  if (!doc) return [];
  const rows = await db.selectFrom("sales_returns as r").leftJoin("sales_order_items as l", "l.id", "r.line_id")
    .select(["r.id", "r.line_id", "r.qty", "r.invoice_line_index", "l.description"]).where("r.order_id", "=", orderId).execute();
  return rows.filter((r) => Number(r.qty) > 0 && invoiceCandidates(doc.snapshot.lines, r).length > 1 && !invoicedLine(doc.snapshot.lines, r)).map((r) => ({
    return_id: r.id, message: "Choose the original invoice line before this return can reach the books.",
    candidates: invoiceCandidates(doc.snapshot.lines, r).map(({ index, line }) => ({ index, description: line.description, price: line.price })),
  }));
}

export async function orderMoneyState(db: Kysely<SalesDB>, orgId: string, orderId: string): Promise<OrderMoneyEvent | null> {
  const order = await db.selectFrom("sales_orders").select(["id", "order_number", "status", "paid", "customer_id", "customer_name", "metadata"]).where("id", "=", orderId).executeTakeFirst();
  // A deleted order says so, so what was posted for it is taken back.
  if (!order) return { orgId, orderId, orderNumber: null, deleted: true, cancelled: true, customer: {}, currency: await platform().money.currency(orgId), invoice: null, legacySettlement: 0, payments: [], returns: [], goods: null };
  const customer = order.customer_id ? await db.selectFrom("sales_customers").select(["id", "name", "address"]).where("id", "=", order.customer_id).executeTakeFirst() : undefined;
  const doc = await db.selectFrom("sales_order_documents").select(["id", "number", "snapshot"]).where("order_id", "=", orderId).where("kind", "=", "invoice").executeTakeFirst();
  const payments = await db.selectFrom("sales_payments").select(["id", "amount", "method", "paid_on"]).where("order_id", "=", orderId).orderBy("created_at").orderBy("id").execute();
  const returns = await db.selectFrom("sales_returns as r").leftJoin("sales_order_items as l", "l.id", "r.line_id")
    .select(["r.id", "r.line_id", "r.qty", "r.invoice_line_index", "r.refund_amount", "r.reason", "r.created_at", "l.unit_price", "l.description"]).where("r.order_id", "=", orderId).orderBy("r.created_at").orderBy("r.id").execute();
  const currency = doc?.snapshot.currency ?? fieldCurrency(order.metadata, "total", await platform().money.currency(orgId));
  const n = (v: string | number | null) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const back = [];
  for (const r of returns) {
    const invoiced = doc ? invoicedLine(doc.snapshot.lines, r) : undefined;
    if (doc && Number(r.qty) > 0 && invoiceCandidates(doc.snapshot.lines, r).length > 1 && !invoiced) throw new Error("A return needs its original invoice line. Choose it on the order before posting to the books.");
    back.push({ id: r.id, value: roundMoneyAmount(n(r.qty) * n(invoiced ? invoiced.price : r.unit_price), currency), refund: n(r.refund_amount), reason: r.reason, date: await platform().accounts.dayFor(null, { now: new Date(r.created_at) }) });
  }
  const settlement = (await moneyOfOrders(db, [order], currency)).get(orderId);
  return {
    legacySettlement: settlement?.tax_taken_as_paid ?? 0,
    orgId, orderId, orderNumber: order.order_number, cancelled: order.status === "cancelled",
    customer: { id: customer?.id ?? null, name: customer?.name ?? order.customer_name, address: customer?.address ?? null },
    currency,
    invoice: doc ? { id: doc.id, number: doc.number, date: doc.snapshot.date, due: doc.snapshot.deadline, subtotal: doc.snapshot.subtotal, tax: doc.snapshot.tax, total: doc.snapshot.total } : null,
    payments: payments.map((p) => ({ id: p.id, amount: n(p.amount), method: p.method, date: p.paid_on })),
    returns: back,
    goods: await goodsOut(db, orderId),
    deleted: false,
  };
}

/** What the goods now out of the shop for this order cost, line by line: what
 *  left less what came back to the shelf, at what it cost as it left. */
async function goodsOut(db: Kysely<SalesDB>, orderId: string): Promise<Array<{ line: string; cost: number; on: string }>> {
  const draws = await db.selectFrom("sales_stock_draws").select(["line_id", "qty", "moved_qty", "unit_cost", "created_at", "kind"]).where("order_id", "=", orderId).where("completed", "=", true).where("unit_cost", "is not", null).orderBy("created_at").execute();
  if (!draws.length) return [];
  const lines = await db.selectFrom("sales_order_items").select(["id", "qty_fulfilled"]).where("order_id", "=", orderId).execute();
  const back = await db.selectFrom("sales_returns").select(["line_id", "restocked"]).where("order_id", "=", orderId).execute();
  const out = [];
  for (const l of lines) {
    const mine = draws.filter((d) => d.line_id === l.id);
    const signed = (d: typeof mine[number]) => (d.kind === "cancel" || d.kind === "return" ? -1 : 1) * Number(d.moved_qty ?? d.qty);
    const drawn = mine.reduce((n, d) => n + signed(d), 0);
    if (!mine.length) continue;
    const unit = drawn > 0 ? Math.max(0, mine.reduce((n, d) => n + signed(d) * Number(d.unit_cost), 0) / drawn) : 0;
    const still = Math.max(0, Math.min(drawn, Number(l.qty_fulfilled) - back.filter((r) => r.line_id === l.id).reduce((n, r) => n + Number(r.restocked || 0), 0)));
    out.push({ line: l.id, cost: Math.round(still * unit * 10_000) / 10_000, on: await platform().accounts.dayFor(null, { now: new Date(mine[0]!.created_at) }) });
  }
  return out;
}

/** Send every marked order that is due, or one order now. Never throws: what
 *  fails stays marked, with why, and the sweep tries it again. */
export async function tellOrderMoney(db: Kysely<SalesDB>, orgId: string, orderId?: string): Promise<void> {
  try {
    await sendMarked(db, orgId, orderId);
  // pass-catch: the change itself is saved and its order stays marked; the sweep sends it.
  } catch (err) {
    console.error("[sales] an order's money could not be told yet:", (err as Error).message);
  }
}

async function sendMarked(db: Kysely<SalesDB>, orgId: string, orderId?: string): Promise<void> {
  let q = db.selectFrom("sales_money_outbox").select("order_id").where((e) => e("told_seq", "<", e.ref("seq"))).orderBy("next_attempt_at").limit(50);
  q = orderId ? q.where("order_id", "=", orderId) : q.where("next_attempt_at", "<=", new Date());
  for (const { order_id } of await q.execute()) {
    // SKIP-IF-BUSY OK: another sender has this order; a change it did not read leaves the order marked, and the sweep sends it.
    await platform().exclusive.run(`sales:money:${orgId}:${order_id}`, async () => {
      const row = await db.selectFrom("sales_money_outbox").selectAll().where("order_id", "=", order_id).where((e) => e("told_seq", "<", e.ref("seq"))).executeTakeFirst();
      if (!row) return;
      const mine = () => db.updateTable("sales_money_outbox").where("order_id", "=", order_id).where("seq", "=", row.seq);
      try {
        const state = await orderMoneyState(db, orgId, order_id);
        const occurredAt = outboxTime(row);
        const completed = withOutboxTime(row.completed, occurredAt);
        await mine().set({ completed: sql`${JSON.stringify(completed)}::jsonb` }).execute();
        if (state) await platform().events.emit("sales.order.money_changed", state, {
          id: `${order_id}:${row.seq}`, completed, occurredAt, required: [],
          acknowledge: async (key) => {
            completed.push(key);
            await mine().set({ completed: sql`${JSON.stringify(completed)}::jsonb` }).execute();
          },
          refused: async () => {},
        });
        await mine().set({ told_seq: row.seq, last_error: null }).execute();
      // pass-catch: the failure is kept on the order's row, which the sweep sends again.
      } catch (err) {
        await mine().set({ last_error: (err as Error).message.slice(0, 1000), attempts: sql`attempts + 1`, next_attempt_at: sql`now() + least(interval '1 minute' * power(2, least(attempts, 9)), interval '6 hours')` }).execute();
      }
    });
  }
}

export async function hasOrderMoneyToTell({ db }: { db: unknown }): Promise<boolean> {
  return !!(await (db as Kysely<SalesDB>).selectFrom("sales_money_outbox").select("order_id").where((e) => e("told_seq", "<", e.ref("seq"))).limit(1).executeTakeFirst());
}

export function registerOrderMoneySweep(): void {
  // SAYS-WHY: only tells the books what already happened here; no record of this module changes.
  platform().sweeps.register(narrowSweep({
    name: "sales.order-money", module: "sales", everyMs: 60_000,
    visit: async ({ orgId, db }) => { await tellOrderMoney(db as Kysely<SalesDB>, orgId); },
  }, hasOrderMoneyToTell));
}
