// A customer sends something back, and money goes back with it (#8790).
//
// A sale used to have only one way back: cancel the whole order. A shop that
// took a mug back had to cancel the entire sale, which kept it marked Paid with
// its paid day and its total and no record of the refund, so the books said
// money was kept on an order that no longer existed. A return puts goods back
// on the shelf, line by line, and a refund is an amount recorded on the order;
// either may stand alone. Nothing here moves real money: it records what was
// refunded, as purchases' returns do.
//
// The rules, read by every door (the page, the route, the assistant):
//   - only what was fulfilled can come back, and only once;
//   - a refund is never more than was paid: nothing on an unpaid order, and
//     never above what is left after earlier refunds;
//   - a paid order that is cancelled, or has goods back, owes a refund until
//     one is recorded ("refund due");
//   - Undo is exact or says no: it takes the stock out again only if all of it
//     is still on the shelf.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { addMoney, fieldCurrency, roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { SalesDB } from "./db.js";
import { withOrderLock } from "./order-lock.js";
import { orderHappened } from "./history.js";
import { moveWithReceipt } from "./stock-draw.js";
import { lineCannotAddUp, lineName, orderTotal } from "./invoice.js";

export interface MoneyLine {
  description?: string | null;
  qty: string | number;
  unit_price: string | number | null;
  qty_returned?: string | number;
  metadata?: Record<string, unknown>;
}

export interface OrderMoney {
  currency: string;
  /** What the lines add up to, before tax and before any return. */
  subtotal: number;
  /** The tax percentage the invoice issued for this order carries; 0 when none was issued. */
  tax_rate: number;
  /** The tax on the subtotal: owed with it, paid with it. */
  tax: number;
  /** What the customer is told they owe before any return: the subtotal and its tax. An issued invoice's total. */
  gross: number;
  /** The price of the goods that came back. */
  returned_value: number;
  /** Refunds recorded so far. */
  refunded: number;
  /** What the payments recorded add up to (#8838), with tax_taken_as_paid. */
  paid_amount: number;
  /** The tax of an order paid in full before its invoice's tax was counted, taken as paid with it. */
  tax_taken_as_paid: number;
  /** What was received and is still kept: what was paid less what was refunded; 0 when unpaid. */
  kept: number;
  /** Refund owed to the customer and not yet recorded; 0 when nothing is due. */
  refund_due: number;
  /** What the sale stands at: the lines less what came back; 0 once cancelled. */
  net_total: number;
  /** The tax in net_total: what the sale itself came to is net_total less this. */
  net_tax: number;
  /** What is still to be paid: the net total less what is kept. */
  owed: number;
  /** Paid in full, part paid, or nothing paid. Never paid while a line can't be added up. */
  state: "paid" | "part" | "unpaid";
  /** Lines holding a number nothing can add up; the figures above leave them out. */
  impossible_lines: number;
  /** Those lines by name, so a file can say which. */
  not_counted: string[];
}

const sum = (xs: readonly number[], currency: string) => roundMoneyAmount(xs.reduce((n, x) => addMoney(n, x, currency), 0), currency);

/** The one answer to "how much?" for an order: the page, the list, the export and the summary all read it.
 *  `payments` are the amounts recorded on the order (#8838); an older caller that has none reads a paid
 *  order as paid in full. `paidBeforeTax` is how much of them was recorded before tax was counted: an
 *  order that amount covers was paid, and its tax is not asked for now. */
export function orderMoney(order: { status: string; paid: boolean; metadata?: Record<string, unknown> }, lines: readonly MoneyLine[], refunds: readonly number[], shopCurrency: string, payments?: readonly number[], taxRate = 0, paidBeforeTax = 0): OrderMoney {
  const currency = fieldCurrency(order.metadata, "total", shopCurrency);
  const total = orderTotal(lines, currency);
  const subtotal = total.amount;
  const rate = Number.isFinite(taxRate) && taxRate > 0 ? taxRate : 0;
  const tax = roundMoneyAmount(subtotal * rate / 100, currency);
  const gross = roundMoneyAmount(subtotal + tax, currency);
  const returned_value = sum(
    lines.map((l) => {
      const price = l.unit_price === null ? null : Number(l.unit_price);
      const back = Number(l.qty_returned ?? 0);
      // A line the subtotal leaves out takes nothing off it when it comes back, or other lines would pay for it.
      return price === null || lineCannotAddUp(l) || !(back > 0) ? 0 : roundMoneyAmount(back * price, currency);
    }),
    currency,
  );
  const refunded = sum(refunds, currency);
  const cancelled = order.status === "cancelled";
  const goodsLeft = roundMoneyAmount(Math.max(0, subtotal - returned_value), currency);
  const taxLeft = roundMoneyAmount(goodsLeft * rate / 100, currency);
  const net_total = cancelled ? 0 : roundMoneyAmount(goodsLeft + taxLeft, currency);
  const tax_taken_as_paid = payments && !cancelled && total.impossible === 0 && paidBeforeTax > 0 && roundMoneyAmount(paidBeforeTax, currency) >= goodsLeft ? taxLeft : 0;
  const paid_amount = payments ? sum([...payments, tax_taken_as_paid], currency) : order.paid ? gross : 0;
  const kept = roundMoneyAmount(Math.max(0, paid_amount - refunded), currency);
  const refund_due = roundMoneyAmount(Math.max(0, paid_amount - refunded - net_total), currency);
  const owed = cancelled ? 0 : roundMoneyAmount(Math.max(0, net_total - kept), currency);
  const adds = total.impossible === 0;
  const state = paid_amount > 0 ? (owed > 0 || !adds ? "part" : "paid") : adds && order.paid && !cancelled && net_total === 0 ? "paid" : "unpaid";
  return { currency, subtotal, tax_rate: rate, tax, gross, returned_value, refunded, paid_amount, tax_taken_as_paid, kept, refund_due, net_total, net_tax: cancelled ? 0 : taxLeft, owed, state, impossible_lines: total.impossible, not_counted: lines.filter(lineCannotAddUp).map(lineName) };
}

export type ReturnInput = { line_id?: string | null; qty?: number | null; refund_amount?: number | null; reason?: string | null };

export type ReturnResult =
  | { ok: true; return_id: string; restocked: number; refunded: number; refund_due: number; impossible_lines: number }
  | { ok: false; code: "not_found" | "nothing_to_record" | "no_such_line" | "too_many" | "nothing_paid" | "too_much_refund"; message: string };

export type UndoReturnResult = { ok: true } | { ok: false; code: "not_found" | "not_on_shelf"; message: string };

/** What an issued invoice settles for its order's money: its tax percentage, and the lines it bills for fewer than were ordered. */
export interface IssuedInvoice { taxRate: number; billed: ReadonlyMap<string, number> }

/** Each order's issued invoice (the snapshot the customer was handed); an order with none is not in it. */
export async function issuedInvoices(db: Kysely<SalesDB>, orderIds: readonly string[]): Promise<Map<string, IssuedInvoice>> {
  const out = new Map<string, IssuedInvoice>();
  if (!orderIds.length) return out;
  const docs = await db.selectFrom("sales_order_documents").select(["order_id", "snapshot"]).where("order_id", "in", [...orderIds]).where("kind", "=", "invoice").execute();
  for (const d of docs) {
    const rate = Number((d.snapshot as { tax_rate?: unknown } | null)?.tax_rate ?? 0);
    const short = d.snapshot?.short_count;
    out.set(d.order_id, { taxRate: Number.isFinite(rate) && rate > 0 ? rate : 0, billed: new Map<string, number>(short?.choice === "bill_made" ? short.lines.map((l) => [l.line_id, l.made] as const) : []) });
  }
  return out;
}

/** The lines as the customer owes for them: a line billed for what was made counts that many. The rest stays on the
 *  order and is owed when it is billed, so the money agrees with the paper and with the books. */
export function billedLines<L extends MoneyLine & { id?: string }>(lines: readonly L[], invoice: IssuedInvoice | undefined): L[] {
  if (!invoice?.billed.size) return [...lines];
  return lines.map((l) => {
    const billed = l.id === undefined ? undefined : invoice.billed.get(l.id);
    if (billed === undefined || !(Number(l.qty) > billed)) return l;
    return { ...l, qty: billed, ...(l.qty_returned === undefined ? {} : { qty_returned: Math.min(Number(l.qty_returned), billed) }) } as L;
  });
}

/** What the payments recorded before tax was counted add up to. */
export const beforeTax = (payments: ReadonlyArray<{ amount: string; tax_counted: boolean }>): number =>
  payments.reduce((n, p) => n + (p.tax_counted ? 0 : Number(p.amount)), 0);

async function read(db: Kysely<SalesDB>, orderId: string) {
  const order = await db.selectFrom("sales_orders").select(["id", "status", "paid", "metadata"]).where("id", "=", orderId).executeTakeFirst();
  if (!order) return null;
  const lines = await db.selectFrom("sales_order_items").select(["id", "part_id", "qty", "qty_fulfilled", "qty_returned", "unit_price", "metadata"]).where("order_id", "=", orderId).execute();
  const returns = await db.selectFrom("sales_returns").select(["id", "line_id", "qty", "restocked", "refund_amount"]).where("order_id", "=", orderId).execute();
  const payments = await db.selectFrom("sales_payments").select(["amount", "tax_counted"]).where("order_id", "=", orderId).execute();
  return { order, lines, returns, payments: payments.map((p) => Number(p.amount)), paidBeforeTax: beforeTax(payments), invoice: (await issuedInvoices(db, [orderId])).get(orderId) };
}

/** Record goods coming back and/or a refund. */
export async function recordReturn(db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string, input: ReturnInput, shopCurrency: string): Promise<ReturnResult> {
  return withOrderLock(db, orgId, userId, orderId, async () => {
    const got = await read(db, orderId);
    if (!got) return { ok: false, code: "not_found", message: "That order is not here any more." };
    const qty = input.qty ?? null;
    const refund = input.refund_amount ?? null;
    if (!(qty && qty > 0) && !(refund !== null && refund > 0)) return { ok: false, code: "nothing_to_record", message: "Say what came back or how much was refunded." };

    let line: (typeof got.lines)[number] | undefined;
    let restocked = 0;
    if (qty && qty > 0) {
      line = got.lines.find((l) => l.id === input.line_id);
      if (!line) return { ok: false, code: "no_such_line", message: "Choose the line it came from." };
      const room = (Number(line.qty_fulfilled) || 0) - (Number(line.qty_returned) || 0);
      if (qty > room) return { ok: false, code: "too_many", message: room > 0 ? `Only ${room} of this line can still come back.` : "Nothing on this line is left to come back: it is not fulfilled, or all of it has already come back." };
    }

    const before = orderMoney(got.order, billedLines(got.lines, got.invoice), got.returns.map((r) => Number(r.refund_amount ?? 0)), shopCurrency, got.payments, got.invoice?.taxRate ?? 0, got.paidBeforeTax);
    if (refund !== null && refund > 0) {
      if (!(roundMoneyAmount(refund, before.currency) > 0)) return { ok: false, code: "nothing_to_record", message: "Say what came back or how much was refunded." };
      if (!(before.paid_amount > 0)) return { ok: false, code: "nothing_paid", message: "Nothing has been paid on this order, so there is nothing to refund." };
      const left = roundMoneyAmount(before.paid_amount - before.refunded, before.currency);
      if (refund > left + 1e-9) return { ok: false, code: "too_much_refund", message: left > 0 ? `A refund can't be more than was paid: ${left} is left to refund.` : "The whole amount paid has already been refunded." };
    }

    let returnId: string;
    if (qty && qty > 0 && line?.part_id) {
      // The shelf and the line settle together under a saved receipt, and the
      // return row is written with them: pressed again after a restart, the
      // goods are put back once.
      const done = await moveWithReceipt(db, orgId, userId, orderId, { id: line.id, part_id: line.part_id }, "return", qty, Number(line.qty_returned) || 0, {
        qty, refund_amount: refund !== null && refund > 0 ? refund : null, reason: input.reason?.trim() || null, created_by: userId,
      });
      restocked = done.moved;
      returnId = done.id;
    } else {
      if (qty && qty > 0 && line) await db.updateTable("sales_order_items").set({ qty_returned: String((Number(line.qty_returned) || 0) + qty), updated_at: new Date() }).where("id", "=", line.id).execute();
      const row = await db
        .insertInto("sales_returns")
        .values({ order_id: orderId, line_id: line?.id ?? null, qty: qty ?? null, restocked, refund_amount: refund !== null && refund > 0 ? refund : null, reason: input.reason?.trim() || null, created_by: userId })
        .returning(["id"])
        .executeTakeFirstOrThrow();
      returnId = row.id;
    }
    const row = { id: returnId };
    const after = await read(db, orderId);
    const money = orderMoney(got.order, billedLines(after!.lines, after!.invoice), after!.returns.map((r) => Number(r.refund_amount ?? 0)), shopCurrency, after!.payments, after!.invoice?.taxRate ?? 0, after!.paidBeforeTax);
    await orderHappened(db, orgId, orderId, { kind: "return", detail: { return_id: row.id, line_id: line?.id ?? null, qty: qty ?? null, restocked, refund: refund ?? null, reason: input.reason?.trim() || null }, by_user: userId });
    return { ok: true, return_id: row.id, restocked, refunded: money.refunded, refund_due: money.refund_due, impossible_lines: money.impossible_lines };
  });
}

/** Take a recorded return back, exactly or not at all. */
export async function undoReturn(db: Kysely<SalesDB>, orgId: string, userId: string | null, orderId: string, returnId: string): Promise<UndoReturnResult> {
  return withOrderLock(db, orgId, userId, orderId, async () => {
    const r = await db.selectFrom("sales_returns").selectAll().where("id", "=", returnId).where("order_id", "=", orderId).executeTakeFirst();
    if (!r) return { ok: false, code: "not_found", message: "That return is not here any more." };
    const line = r.line_id ? await db.selectFrom("sales_order_items").select(["id", "part_id", "qty_returned"]).where("id", "=", r.line_id).executeTakeFirst() : undefined;
    const put = Number(r.restocked) || 0;
    if (put > 0 && line?.part_id) {
      // Takes back exactly what went on the shelf, or nothing; the receipt
      // finishes the line and deletes the return in one write.
      const { moved, refused } = await moveWithReceipt(db, orgId, userId, orderId, { id: line.id, part_id: line.part_id }, "unreturn", put, Number(line.qty_returned) || 0, { return_id: returnId, return_qty: Number(r.qty) || 0 });
      if (moved < put) {
        const have = Math.min(put, Number((await platform().entities.lookup(orgId, "inventory:part", line.part_id).catch(() => null))?.fields?.qty ?? 0) || 0);
        // All of it is there and it still may not leave (it is on hold): inventory's reason, not a count.
        if (refused && have >= put) return { ok: false, code: "not_on_shelf", message: `${refused.message} So this can't be undone, and nothing was changed.` };
        return { ok: false, code: "not_on_shelf", message: `Only ${have} of the ${put} that went back on the shelf are still there, so this can't be undone. Nothing was changed.` };
      }
    } else {
      if (line && r.qty) await db.updateTable("sales_order_items").set({ qty_returned: String(Math.max(0, (Number(line.qty_returned) || 0) - Number(r.qty))), updated_at: new Date() }).where("id", "=", line.id).execute();
      await db.deleteFrom("sales_returns").where("id", "=", returnId).execute();
    }
    await orderHappened(db, orgId, orderId, { kind: "return", detail: { return_id: returnId, undone: true, qty: r.qty === null ? null : Number(r.qty), refund: r.refund_amount === null ? null : Number(r.refund_amount) }, by_user: userId });
    return { ok: true };
  });
}

/** Every order's money, for a page of orders, from one read of their lines and refunds. */
export async function moneyOfOrders(
  db: Kysely<SalesDB>,
  orders: ReadonlyArray<{ id: string; status: string; paid: boolean; metadata: Record<string, unknown> }>,
  shopCurrency: string,
): Promise<Map<string, OrderMoney>> {
  const out = new Map<string, OrderMoney>();
  if (!orders.length) return out;
  if (orders.length > 1000) {
    for (let offset = 0; offset < orders.length; offset += 1000) {
      for (const [id, money] of await moneyOfOrders(db, orders.slice(offset, offset + 1000), shopCurrency)) out.set(id, money);
    }
    return out;
  }
  const ids = orders.map((o) => o.id);
  const lines = await db.selectFrom("sales_order_items").select(["id", "order_id", "description", "qty", "unit_price", "qty_returned", "metadata"]).where("order_id", "in", ids).execute();
  const refunds = await db.selectFrom("sales_returns").select(["order_id", "refund_amount"]).where("order_id", "in", ids).where("refund_amount", "is not", null).execute();
  const payments = await db.selectFrom("sales_payments").select(["order_id", "amount", "tax_counted"]).where("order_id", "in", ids).execute();
  const invoices = await issuedInvoices(db, ids);
  const paidOn = (id: string) => payments.filter((p) => p.order_id === id);
  for (const o of orders) out.set(o.id, orderMoney(o, billedLines(lines.filter((l) => l.order_id === o.id), invoices.get(o.id)), refunds.filter((r) => r.order_id === o.id).map((r) => Number(r.refund_amount)), shopCurrency, paidOn(o.id).map((p) => Number(p.amount)), invoices.get(o.id)?.taxRate ?? 0, beforeTax(paidOn(o.id))));
  return out;
}
