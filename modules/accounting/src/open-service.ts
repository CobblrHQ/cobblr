// What a person or the assistant does with what is owed, on both sides: record
// a payment, credit, give a credit back, match, take a match back, void.

import { sql } from "kysely";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { isRealDay } from "@cobblr/platform-contract/day";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import type { Db, Side, Trx } from "./db.js";
import { aging, applyItems, partyKey, postItem, readItem, readItems, statement, undoApplication, voidItem, type Item, type ItemWho, type Offset, type OpenItem, type Party } from "./items.js";
import { accountOfRole, LedgerRefused, lockBooks, type Log } from "./ledger.js";
import { nextCreditNumber } from "./order-money.js";
import { rateOn } from "./rates.js";
import { change, findAccount, type Who } from "./service.js";

const day = z.string().refine(isRealDay, "Use a day on the calendar, as YYYY-MM-DD.");
const amount = z.number().finite().positive("The amount has to be more than zero.").max(1e13);
const said = (max: number) => optionalField(z.string().trim().max(max));

export const PaymentInput = z.object({
  request_id: z.string().uuid(),
  side: z.enum(["receivable", "payable"]),
  /** What it pays: item ids, each with an amount or as much as fits. */
  items: z.array(z.object({ id: z.string().uuid(), amount: optionalField(amount) }).strict()).max(200).default([]),
  /** Who paid or was paid, when it is on account: a party key from the list, or a name. */
  party: said(300),
  amount,
  date: optionalField(day),
  method: said(40),
  reference: said(100),
  /** The money account it went into or out of: number, name or id. */
  account: said(200),
  currency: optionalField(z.string().regex(/^[A-Z]{3}$/)),
  rate: optionalField(z.number().positive().finite()),
  /** Put what is left over on the oldest open items instead of leaving it on account. */
  oldest: z.boolean().default(false),
}).strict();
export type PaymentInput = z.infer<typeof PaymentInput>;

export async function whoAt(who: Who): Promise<{ w: ItemWho; today: string }> {
  return { w: { ...who, home: await platform().money.currency(who.orgId) }, today: await platform().accounts.dayFor(who.userId) };
}

const partyOf = (i: Item): Party & { key: string } => ({ id: i.party_id, name: i.party_name, address: i.party_address, key: i.party_key });

/** The customer or vendor by the list's key or by name; a new name is a new one. */
export async function findParty(trx: Trx, side: Side, text: string): Promise<Party> {
  const known = await readItems(trx, { side, party: text });
  if (known.length) return partyOf(known.at(-1)!);
  const named = (await readItems(trx, { side, q: text })).filter((i) => i.party_name.toLowerCase() === text.toLowerCase());
  const keys = new Set(named.map((i) => i.party_key));
  if (keys.size > 1) throw new LedgerRefused("which_party", `More than one is called ${text}. Choose what the payment is for instead.`, 400);
  return named.length ? partyOf(named.at(-1)!) : { name: text };
}

/** The account the money moved through: the one named, else the chart's checking account. */
export async function moneyAccount(trx: Trx, text?: string | null): Promise<{ account_id: string } | { role: "bank" }> {
  if (!text) return { role: "bank" };
  const a = await findAccount(trx, text);
  if (a.type !== "asset" && a.type !== "liability") throw new LedgerRefused("not_a_money_account", `${a.name} doesn't hold money. Choose a bank, cash or card account.`, 400);
  if (a.role === "receivable" || a.role === "payable") throw new LedgerRefused("not_a_money_account", `${a.name} is what is owed, not where money is kept.`, 400);
  return { account_id: a.id };
}

export async function recordPayment(db: Db, who: Who, input: PaymentInput): Promise<{ payment: Item; applied: number; on_account: number; match_ids: string[] }> {
  input = PaymentInput.parse(input);
  const fingerprint = JSON.stringify(input);
  const { w, today } = await whoAt(who);
  const date = input.date ?? today;
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const prior = await trx.selectFrom("accounting_payment_requests").selectAll().where("id", "=", input.request_id).executeTakeFirst();
    if (prior) {
      if (prior.input !== fingerprint) throw new LedgerRefused("request_changed", "Use a new request identifier for a different payment.", 409);
      return JSON.parse(prior.result) as { payment: Item; applied: number; on_account: number; match_ids: string[] };
    }
    const targets = [];
    for (const t of input.items) targets.push({ item: await readItem(trx, t.id), amount: t.amount ?? null });
    const first = targets[0]?.item;
    if (!first && !input.party) throw new LedgerRefused("who_paid", input.side === "receivable" ? "Say who paid, or what it pays." : "Say who was paid, or what it pays.", 400);
    const wrong = targets.find((t) => t.item.side !== input.side || !t.item.owed || t.item.party_key !== first!.party_key || t.item.currency !== first!.currency);
    if (wrong) throw new LedgerRefused("mixed_items", "One payment pays open items of one customer or vendor, in one currency.", 400);
    const party = first ? partyOf(first) : await findParty(trx, input.side, input.party!);
    const currency = first?.currency ?? input.currency ?? w.home;
    const asked = roundMoneyAmount(targets.reduce((n, t) => n + (t.amount ?? 0), 0), currency);
    if (asked > input.amount) throw new LedgerRefused("too_much", `The amounts add up to ${asked}, more than the ${input.amount} paid.`, 400);
    const { item: payment } = await postItem(trx, log, w, {
      side: input.side, kind: "payment", party, number: input.reference ?? "", date, currency, rate: input.rate ?? (await rateOn(who.orgId, currency, w.home, date)), method: input.method ?? null,
      offsets: [{ ...(await moneyAccount(trx, input.account)), amount: input.amount }],
    });
    const match_ids: string[] = [];
    let left = roundMoneyAmount(input.amount, currency);
    const put = async (owed: OpenItem, upTo: number | null) => {
      const v = Math.min(left, upTo ?? owed.open);
      if (!(v > 0)) return;
      const match = await applyItems(trx, log, w, { owed: owed.id, settles: payment.id, amount: v, on: date });
      if (match) match_ids.push(match.id);
      left = roundMoneyAmount(left - v, currency);
    };
    // Named amounts first, so an item that takes "as much as fits" never uses up another's.
    for (const t of targets) if (t.amount !== null) await put(t.item, t.amount);
    for (const t of targets) if (t.amount === null) await put(t.item, null);
    if (input.oldest && left > 0) {
      const open = (await readItems(trx, { side: input.side, party: partyKey(party), openOnly: true })).filter((i) => i.owed && i.kind !== "refund" && i.currency === currency);
      for (const i of open.sort((a, b) => (a.due_on ?? a.item_date).localeCompare(b.due_on ?? b.item_date))) await put(i, null);
    }
    const result = { payment, match_ids, applied: roundMoneyAmount(input.amount - left, currency), on_account: left };
    await trx.insertInto("accounting_payment_requests").values({ id: input.request_id, input: fingerprint, result: JSON.stringify(result) }).execute();
    return result;
  });
}

export const CreditInput = z.object({
  /** The invoice or bill it comes off. */
  item: z.string().uuid(),
  amount,
  reason: said(500),
  number: said(100),
  date: optionalField(day),
}).strict();

/** A credit note against one invoice, or a vendor's credit against one bill, with its share of the tax. */
export async function issueCredit(db: Db, who: Who, input: z.infer<typeof CreditInput>): Promise<{ credit: Item; applied: number }> {
  const { w, today } = await whoAt(who);
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const on = await readItem(trx, input.item);
    if (on.void_entry_id || (on.kind !== "invoice" && on.kind !== "bill")) throw new LedgerRefused("not_creditable", "A credit is made against an invoice or a bill that still stands.", 400);
    if (input.amount > Number(on.total)) throw new LedgerRefused("too_much", `That is more than the ${Number(on.total)} it came to.`, 400);
    const tax = roundMoneyAmount((input.amount * Number(on.tax)) / Number(on.total), on.currency);
    const net = roundMoneyAmount(input.amount - tax, on.currency);
    // A bill's credit goes back to the accounts the bill was put on, in the same shares.
    const offsets = on.side === "receivable" ? [{ role: "sales_returns" as const, amount: net }, { role: "sales_tax" as const, amount: tax }] : await sharesOf(trx, on, input.amount);
    const { item: credit } = await postItem(trx, log, w, {
      side: on.side, kind: "credit", party: partyOf(on), number: input.number || (on.side === "receivable" ? await nextCreditNumber(trx) : ""), date: input.date ?? today, currency: on.currency, rate: Number(on.fx_rate), tax,
      memo: `${on.side === "receivable" ? "Credit note" : "Vendor credit"} for ${on.number || "a bill"}, ${on.party_name}${input.reason ? `: ${input.reason}` : ""}`, order_ref: on.order_ref, source: { kind: "accounting:item", id: on.id }, offsets,
    });
    const put = Math.min(on.open, Number(credit.total));
    if (put > 0) await applyItems(trx, log, w, { owed: on.id, settles: credit.id, amount: put, on: input.date ?? today });
    return { credit, applied: put };
  });
}

/** A vendor's credit, spread over the accounts its bill was put on. What was
 *  cleared from received goods goes back there only as far as goods were sent
 *  back; the rest of it was a better price. */
async function sharesOf(trx: Trx, on: Item, amount: number): Promise<Offset[]> {
  const lines = await trx.selectFrom("accounting_lines").select(["account_id", "debit", "credit"]).where("entry_id", "=", on.entry_id).where("position", ">", 1).orderBy("position").execute();
  const total = Number(on.total);
  const out: Offset[] = lines.map((l) => ({ account_id: l.account_id, amount: roundMoneyAmount(((Number(l.debit) - Number(l.credit)) * amount) / total, on.currency) }));
  // Rounding leaves a cent somewhere: the last line takes it.
  const off = roundMoneyAmount(amount - out.reduce((n, l) => n + l.amount, 0), on.currency);
  out[out.length - 1]!.amount = roundMoneyAmount(out[out.length - 1]!.amount + off, on.currency);
  const waiting = (await accountOfRole(trx, "received_not_billed")).id;
  const share = roundMoneyAmount(out.filter((l) => l.account_id === waiting).reduce((n, l) => n + l.amount, 0), on.currency);
  if (share <= 0) return out;
  const back = await sql<{ left: string }>`
    select coalesce((select sum(greatest(l.cleared + r.returned_amount - r.amount, 0)) from accounting_bill_lines l join accounting_receipts r on r.id = l.receipt_id where l.item_id = ${on.id}), 0)
         - coalesce((select sum(l.credit) from accounting_items i join accounting_lines l on l.entry_id = i.entry_id where i.source_kind = 'accounting:item' and i.source_id = ${on.id} and i.void_entry_id is null and l.account_id = ${waiting}), 0) as left`.execute(trx);
  const toGoods = Math.min(share, Math.max(0, roundMoneyAmount(Number(back.rows[0]!.left), on.currency)));
  return [...out.filter((l) => l.account_id !== waiting), { account_id: waiting, amount: toGoods }, { role: "price_difference" as const, amount: roundMoneyAmount(share - toGoods, on.currency) }].filter((l) => l.amount !== 0);
}

export const RefundInput = z.object({
  /** The credit or the overpayment that is given back. */
  item: z.string().uuid(),
  amount: optionalField(amount),
  date: optionalField(day),
  method: said(40),
  reference: said(100),
  account: said(200),
}).strict();

/** Money back for a credit nobody is going to use: out to a customer, or in from a vendor. */
export async function refundItem(db: Db, who: Who, input: z.infer<typeof RefundInput>): Promise<{ refund: Item }> {
  const { w, today } = await whoAt(who);
  const date = input.date ?? today;
  return change(db, who, async (trx, log) => {
    await lockBooks(trx);
    const from = await readItem(trx, input.item);
    if (from.owed) throw new LedgerRefused("not_refundable", "Only a credit or a payment that is not used up can be refunded.", 400);
    const v = input.amount ?? from.open;
    if (!(from.open > 0) || v > from.open) throw new LedgerRefused("too_much", from.open > 0 ? `Only ${from.open} of it is not used.` : "All of it is used.");
    const { item: refund } = await postItem(trx, log, w, {
      side: from.side, kind: "refund", party: partyOf(from), number: input.reference ?? "", date, currency: from.currency, rate: await rateOn(who.orgId, from.currency, w.home, date), method: input.method ?? null, order_ref: from.order_ref,
      offsets: [{ ...(await moneyAccount(trx, input.account)), amount: v }],
    });
    await applyItems(trx, log, w, { owed: refund.id, settles: from.id, amount: v, on: date });
    return { refund };
  });
}

const atItem = <T>(run: (trx: Trx, log: Log, w: ItemWho, today: string) => Promise<T>) => async (db: Db, who: Who): Promise<T> => {
  const { w, today } = await whoAt(who);
  return change(db, who, (trx, log) => run(trx, log, w, today));
};
export const matchItems = (db: Db, who: Who, m: { owed: string; settles: string; amount?: number | null }) => atItem(async (trx, log, w, today) => {
  const r = await applyItems(trx, log, w, { ...m, on: today });
  if (!r) throw new LedgerRefused("nothing_open", "One of them has nothing left open.");
  return r;
})(db, who);
export const unmatch = (db: Db, who: Who, id: string) => atItem((trx, log, w, today) => undoApplication(trx, log, w, id, today))(db, who);
export const voidOne = (db: Db, who: Who, id: string, o: { bank_cancelled?: boolean; unapply?: boolean; reason?: string | null; match_ids?: string[] }) => atItem(async (trx, log, w, today) => {
  const gone = await voidItem(trx, log, w, id, today, { bank_cancelled: o.bank_cancelled, unapply: o.unapply, memo: o.reason, match_ids: o.match_ids });
  // A payment that never happened leaves no check behind for the bank to pay.
  await trx.updateTable("accounting_checks").set({ status: "void", voided_on: gone.voided_on, void_reason: o.reason?.trim() || "The payment was voided" }).where("item_id", "=", id).where("status", "=", "issued").execute();
  return gone;
})(db, who);

export async function itemDetail(db: Db, id: string) {
  const exported = await db.selectFrom("accounting_run_payments as p").innerJoin("accounting_payment_runs as r", "r.id", "p.run_id").select("r.id").where("p.item_id", "=", id).where("r.ach_sealed", "is not", null).executeTakeFirst();
  const item = await readItem(db, id);
  const matches = await db.selectFrom("accounting_applications as x").innerJoin("accounting_items as i", (j) => j.on((e) => e.or([e.and([e("x.owed_id", "=", id), e("i.id", "=", e.ref("x.settles_id"))]), e.and([e("x.settles_id", "=", id), e("i.id", "=", e.ref("x.owed_id"))])])))
    .select(["x.id", "x.amount", "x.applied_on", "i.id as item_id", "i.kind", "i.number", "i.item_date"]).where("x.undone_on", "is", null).orderBy("x.created_at").execute();
  return { ...figures(item), bank_cancellation_required: !!exported, matches: matches.map((m) => ({ ...m, amount: Number(m.amount) })) };
}
export const figures = (i: OpenItem) => ({ ...i, subtotal: Number(i.subtotal), tax: Number(i.tax), total: Number(i.total), home_total: Number(i.home_total), fx_rate: Number(i.fx_rate) });

export async function agingAt(db: Db, who: Who, side: Side, asOf?: string | null) {
  const { w, today } = await whoAt(who);
  if (asOf && !isRealDay(asOf)) throw new LedgerRefused("not_a_day", "Use a day on the calendar, as YYYY-MM-DD.", 400);
  return aging(db, side, asOf || today, w.home);
}
export async function statementFor(db: Db, who: Who, side: Side, party: string, r: { from?: string | null; to?: string | null; currency?: string | null }) {
  const to = r.to || (await platform().accounts.dayFor(who.userId));
  const from = r.from || `${to.slice(0, 7)}-01`;
  if (!isRealDay(to) || !isRealDay(from) || from > to) throw new LedgerRefused("not_a_day", "Use days on the calendar, the first before the last.", 400);
  return statement(db, side, party, from, to, r.currency);
}
