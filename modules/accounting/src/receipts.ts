// What arrived on a purchase order, told by the module that has the order.
//
// Stock that arrives is an asset before its bill does: it is posted to
// inventory against "Goods received, not billed", and the bill clears that.
// These events also move the stock itself, and a subscriber that throws holds
// the stock up. An arrival the books refuse stays unpriced for its bill;
// take-backs and returns stay in the accounting inbox until they can post.

import { keepAccountingEvent } from "./kept-events.js";
import { z } from "zod";
import { sql, type Selectable } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { isRealDay } from "@cobblr/platform-contract/day";
import type { Db, ReceiptsTable, Trx } from "./db.js";
import type { ItemWho } from "./items.js";
import { LedgerRefused, lockBooks, postEntry, reverseEntry, type Log } from "./ledger.js";
import { accountingOn, openDay } from "./order-money.js";
import { change } from "./service.js";
import { rateOn } from "./rates.js";

export type Receipt = Selectable<ReceiptsTable>;

export const Arrived = z.object({
  orgId: z.string(), operationId: z.string().uuid(), orderId: z.string().uuid(), orderItemId: z.string().uuid(),
  delta: z.number(), qty: z.number(), lineCost: z.number().nullish(), description: z.string().nullish(),
  vendorId: z.string().uuid().nullish(), vendor: z.string().nullish(), orderNumber: z.string().nullish(), currency: z.string().nullish(), receivedOn: z.string().nullish(),
});
export type Arrived = z.infer<typeof Arrived>;

export async function takeArrival(trx: Trx, log: Log, who: ItemWho, a: Arrived, today: string, rate: number | null, refusal: string | null = null): Promise<void> {
  const settings = await lockBooks(trx);
  const on = isRealDay(a.receivedOn) ? a.receivedOn : today;
  // Nothing went on the shelf: an old purchase being written down, not goods to pay for.
  if (settings.books === "elsewhere" || on < settings.starts_on || !(a.delta > 0) || !(a.qty > 0)) return;
  if (await trx.selectFrom("accounting_receipts").select("id").where("id", "=", a.operationId).executeTakeFirst()) return;
  // A billed receipt stays when the arrival is taken back, so the same goods arriving are already in the books.
  if (await trx.selectFrom("accounting_receipts").select("id").where("line_ref", "=", a.orderItemId).where("gone_on", "is", null).executeTakeFirst()) return;
  // Received again after it was taken back: the event leaves its cost out the second time.
  const before = a.lineCost == null ? await trx.selectFrom("accounting_receipts").select(["amount"]).where("line_ref", "=", a.orderItemId).where("gone_on", "is not", null).orderBy("created_at", "desc").executeTakeFirst() : undefined;
  const currency = a.currency || who.home;
  const cost = a.lineCost ?? (before?.amount == null ? null : Number(before.amount));
  const amount = refusal || rate == null || cost == null || !Number.isFinite(cost) || cost < 0 ? null : roundMoneyAmount(cost, currency);
  const day = await openDay(trx, on, today);
  const about = `${a.description?.trim() || "Goods"}${a.orderNumber ? `, order ${a.orderNumber}` : ""}`;
  let entryId: string | null = null;
  if (amount && rate != null) {
    const { entry } = await postEntry(trx, log, {
      ...who, date: day, currency, rate, kind: "receipt", memo: `Received: ${about}`, source: { kind: "purchases:order", id: a.orderId }, sourceKey: `purchases:receipt:${a.operationId}`,
      lines: [{ role: "inventory_asset", debit: amount }, { role: "received_not_billed", credit: amount }],
    });
    entryId = entry.id;
  }
  await trx.insertInto("accounting_receipts").values({
    id: a.operationId, order_ref: a.orderId, line_ref: a.orderItemId, order_number: a.orderNumber ?? null, party_id: a.vendorId ?? null, party_name: a.vendor?.trim() || "Vendor not named",
    description: a.description?.trim() ?? "", qty: String(a.qty), amount: amount == null ? null : String(amount), currency, fx_rate: (currency === who.home ? "1" : rate == null ? null : String(rate)), received_on: day, entry_id: entryId, posting_note: refusal ?? (rate == null ? "No exchange rate was available. The bill will decide the cost." : null), gone_on: null,
  }).execute();
}

/** The receive was taken back: it never arrived. One that is already billed stays, for a person to sort out. */
export async function takeBackArrival(trx: Trx, log: Log, who: ItemWho, lineId: string, today: string): Promise<void> {
  await lockBooks(trx);
  const r = await trx.selectFrom("accounting_receipts").selectAll().where("line_ref", "=", lineId).where("gone_on", "is", null).orderBy("created_at", "desc").executeTakeFirst();
  if (!r || (await clearedOf(trx, [r.id])).get(r.id)?.qty) return;
  const day = today > r.received_on ? today : r.received_on;
  if (r.entry_id) await reverseEntry(trx, log, { ...who, entryId: r.entry_id, date: day });
  await trx.updateTable("accounting_receipts").set({ gone_on: day }).where("id", "=", r.id).execute();
}

/** Goods sent back to the vendor leave inventory at what they came in at; the vendor's credit clears the other side. */
export async function takeReturn(trx: Trx, log: Log, who: ItemWho, v: { returnId: string; revision: number; lineId: string; delta: number; qty: number }, today: string): Promise<void> {
  await lockBooks(trx);
  let state = await trx.selectFrom("accounting_receipt_returns").selectAll().where("return_id", "=", v.returnId).executeTakeFirst();
  if (!state) {
    const legacy = await trx.selectFrom("accounting_entries").select("id").where("source_key", "=", `purchases:return:${v.returnId}`).executeTakeFirst();
    if (legacy) {
      const reversed = await trx.selectFrom("accounting_entries").select("id").where("reverses_id", "=", legacy.id).executeTakeFirst();
      const receipt = await trx.selectFrom("accounting_receipts").select("id").where("line_ref", "=", v.lineId).where("gone_on", "is", null).executeTakeFirst();
      if (receipt) {
        const lines = await trx.selectFrom("accounting_lines").select("credit").where("entry_id", "=", legacy.id).execute();
        state = { return_id: v.returnId, receipt_id: receipt.id, revision: -1, active: !reversed, qty: String(v.qty), amount: String(lines.reduce((n, l) => n + Number(l.credit), 0)), entry_id: legacy.id };
        await trx.insertInto("accounting_receipt_returns").values(state).onConflict((c) => c.column("return_id").doNothing()).execute();
        state = await trx.selectFrom("accounting_receipt_returns").selectAll().where("return_id", "=", v.returnId).executeTakeFirstOrThrow();
      }
    }
  }
  const active = v.delta < 0;
  const revision = v.revision;
  if (state && revision <= state.revision) return;
  let receiptQuery = trx.selectFrom("accounting_receipts").selectAll();
  receiptQuery = state ? receiptQuery.where("id", "=", state.receipt_id) : receiptQuery.where("line_ref", "=", v.lineId).where("gone_on", "is", null);
  const r = await receiptQuery.orderBy("created_at", "desc").executeTakeFirst();
  if (!r) return;
  if (state?.active === active) {
    await trx.updateTable("accounting_receipt_returns").set({ revision }).where("return_id", "=", v.returnId).execute();
    return;
  }
  let qty = 0, amount = 0, entryId: string | null = null;
  if (active) {
    qty = Math.min(v.qty, Math.max(0, Number(r.qty) - Number(r.returned_qty)));
    const remaining = Math.max(0, Number(r.amount) - Number(r.returned_amount));
    amount = r.amount == null ? 0 : qty >= Number(r.qty) - Number(r.returned_qty) ? remaining : Math.min(remaining, roundMoneyAmount(Number(r.amount) * qty / Number(r.qty), r.currency));
    if (amount > 0 && r.fx_rate != null) {
      const { entry } = await postEntry(trx, log, { ...who, date: today, currency: r.currency, rate: Number(r.fx_rate), kind: "receipt", memo: `Sent back: ${r.description || "Goods"}, ${r.party_name}`, source: { kind: "purchases:order", id: r.order_ref }, sourceKey: `purchases:return:${v.returnId}:${revision}`, lines: [{ role: "received_not_billed", debit: amount }, { role: "inventory_asset", credit: amount }] });
      entryId = entry.id;
    }
  } else if (state?.active) {
    qty = Number(state.qty); amount = Number(state.amount);
    if (state.entry_id) await reverseEntry(trx, log, { ...who, entryId: state.entry_id, date: today });
  }
  const sign = active ? 1 : -1;
  await trx.updateTable("accounting_receipts").set({ returned_qty: sql`greatest(returned_qty + ${sign * qty}, 0)`, returned_amount: sql`greatest(returned_amount + ${sign * amount}, 0)` }).where("id", "=", r.id).execute();
  const values = { receipt_id: r.id, revision, active, qty: String(qty), amount: String(amount), entry_id: entryId };
  await trx.insertInto("accounting_receipt_returns").values({ return_id: v.returnId, ...values }).onConflict((c) => c.column("return_id").doUpdateSet(values)).execute();
}

/** How much of each receipt the bills that still stand have taken. */
export async function clearedOf(db: Db | Trx, ids: readonly string[]): Promise<Map<string, { qty: number; amount: number }>> {
  if (!ids.length) return new Map();
  const rows = await db.selectFrom("accounting_bill_lines as l").innerJoin("accounting_items as i", "i.id", "l.item_id").where("i.void_entry_id", "is", null).where("l.receipt_id", "in", [...ids])
    .select(["l.receipt_id", sql<string>`sum(coalesce(l.qty, 0))`.as("qty"), sql<string>`sum(l.cleared)`.as("amount")]).groupBy("l.receipt_id").execute();
  return new Map(rows.map((r) => [r.receipt_id!, { qty: Number(r.qty), amount: Number(r.amount) }]));
}

export interface WaitingReceipt { id: string; order_ref: string; order_number: string | null; party_id: string | null; party_name: string; description: string; received_on: string; currency: string; fx_rate: number | null; qty: number; amount: number | null; left_qty: number; left_amount: number | null; posting_note: string | null }
/** What arrived and has not been billed in full, oldest first. */
export async function waitingReceipts(db: Db | Trx, ids?: readonly string[]): Promise<WaitingReceipt[]> {
  let q = db.selectFrom("accounting_receipts").selectAll().where("gone_on", "is", null).orderBy("received_on").orderBy("created_at");
  if (ids) q = q.where("id", "in", [...ids]);
  const rows = ids && !ids.length ? [] : await q.execute();
  const taken = await clearedOf(db, rows.map((r) => r.id));
  return rows.map((r) => {
    const t = taken.get(r.id) ?? { qty: 0, amount: 0 };
    return {
      posting_note: r.posting_note, id: r.id, order_ref: r.order_ref, order_number: r.order_number, party_id: r.party_id, party_name: r.party_name, description: r.description, received_on: r.received_on, currency: r.currency, fx_rate: r.fx_rate == null ? null : Number(r.fx_rate),
      qty: Number(r.qty), amount: r.amount == null ? null : Number(r.amount),
      left_qty: Math.max(0, Number((Number(r.qty) - Number(r.returned_qty) - t.qty).toFixed(6))), left_amount: r.amount == null ? null : Math.max(0, roundMoneyAmount(Number(r.amount) - Number(r.returned_amount) - t.amount, r.currency)),
    };
  }).filter((r) => ids || r.left_qty > 0);
}

const Returned = z.object({ orgId: z.string(), orderItemId: z.string(), returnId: z.string(), delta: z.number(), qty: z.number(), revision: z.number().int().nonnegative().default(0) });

export function registerReceipts(): void {
  const hear = <S extends z.ZodTypeAny>(event: string, shape: S, take: (trx: Trx, log: Log, w: ItemWho, p: z.infer<S>, today: string, rate: number | null) => Promise<void>) =>
    // SAYS-WHY: every entry the books make says in its memo what it is for (postEntry in ledger.ts).
    keepAccountingEvent(event, async (payload) => {
      const orgId = (payload as { orgId?: unknown } | null)?.orgId;
      if (typeof orgId !== "string" || !(await accountingOn(orgId))) return;
      const p = shape.safeParse(payload);
      if (!p.success) { console.warn(`[accounting] ${event} was not in a shape the books can read:`, p.error.message); return; }
      const w = { orgId, userId: null, home: await platform().money.currency(orgId) };
      const today = await platform().accounts.dayFor(null);
      let rate: number | null = 1;
      if (event === "purchases.order_item.received") {
        const a = Arrived.parse(p.data);
        if (a.currency && a.currency !== w.home) {
          try { rate = await rateOn(orgId, a.currency, w.home, isRealDay(a.receivedOn) ? a.receivedOn : today); }
          // pass-catch: a missing rate leaves the receipt unpriced for its bill.
          catch (e) { if (!(e instanceof LedgerRefused)) throw e; rate = null; }
        }
      }
      const db = (await platform().tenants.getDb(orgId)) as Db;
      try {
        await change(db, w, (trx, log) => take(trx, log, w, p.data as z.infer<S>, today, rate));
      // pass-catch: the books said no (a closed period, no rate); the stock still moves, and the bill decides the cost.
      } catch (e) {
        if (!(e instanceof LedgerRefused) || event !== "purchases.order_item.received") throw e;
        const arrival = Arrived.parse(p.data);
        await change(db, w, (trx, log) => takeArrival(trx, log, w, arrival, today, null, `Not posted: ${e.message} The bill will decide the cost.`));
      }
    });
  hear("purchases.order_item.received", Arrived, (trx, log, w, a, today, rate) =>
    takeArrival(trx, log, w, rate == null ? { ...a, lineCost: null } : a, today, rate));
  hear("purchases.order_item.unreceived", Arrived.pick({ orgId: true, orderItemId: true }), (trx, log, w, p, today) => takeBackArrival(trx, log, w, p.orderItemId, today));
  hear("purchases.order_item.returned", Returned, (trx, log, w, p, today) => takeReturn(trx, log, w, { returnId: p.returnId, revision: p.revision, lineId: p.orderItemId, delta: p.delta, qty: p.qty }, today));
}
