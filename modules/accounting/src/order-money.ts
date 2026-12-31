// What an order's money came to, told by the module that has the order.
//
// The event carries the WHOLE state of the order's money (its invoice, every
// payment, everything that came back), never one step of it. So a repeated, a
// late or a lost delivery all end the same way: the books are brought to what
// the order says now. An item that is new is posted, one that is gone is
// voided, and what is matched to what follows from both.

import { keepAccountingEvent } from "./kept-events.js";
import { z } from "zod";
import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import { isRealDay } from "@cobblr/platform-contract/day";
import type { Db, Trx } from "./db.js";
import { applyItems, partyKey, postItem, readItems, sameParty, voidItem, type ItemWho, type OpenItem } from "./items.js";
import { LedgerRefused, accountOfRole, lockBooks, postEntry, type Log } from "./ledger.js";
import { change } from "./service.js";
import { rateOn } from "./rates.js";

export const ORDER_MONEY_EVENT = "sales.order.money_changed";

const day = z.string().refine(isRealDay);
const amount = z.number().finite().min(0);
export const OrderMoney = z.object({
  orgId: z.string(),
  orderId: z.string().uuid(),
  orderNumber: z.string().nullish(),
  /** The order is gone: what was posted for it is taken back. */
  deleted: z.boolean().optional(),
  cancelled: z.boolean().default(false),
  customer: z.object({ id: z.string().uuid().nullish(), name: z.string().nullish(), address: z.string().nullish() }),
  currency: z.string().regex(/^[A-Z]{3}$/),
  invoice: z.object({ id: z.string(), number: z.string(), date: day, due: day.nullish(), subtotal: amount, tax: amount, total: amount }).nullish(),
  legacySettlement: amount.optional(),
  payments: z.array(z.object({ id: z.string(), amount, method: z.string().nullish(), date: day })),
  /** `value` is the price of the goods that came back, before tax; `refund` the money given back. */
  returns: z.array(z.object({ id: z.string(), value: amount, refund: amount, date: day, reason: z.string().nullish() })),
  /** What the goods now out for each line cost, in the workspace's currency. */
  goods: z.array(z.object({ line: z.string(), cost: amount, on: day })).nullish(),
});
export type OrderMoney = z.infer<typeof OrderMoney>;

/** Is Accounting on here? The bus does not ask, and the tables outlive a switch-off. */
export async function accountingOn(orgId: string): Promise<boolean> {
  const meta = platform().db.meta as unknown as Kysely<{ org_modules: { org_id: string; module_name: string } }>;
  return !!(await meta.selectFrom("org_modules").select("org_id").where("org_id", "=", orgId).where("module_name", "=", "accounting").executeTakeFirst());
}

/** The day a thing counts on: its own, or today when its own is in a closed period. */
export async function openDay(trx: Trx, on: string, today: string): Promise<string> {
  const shut = await trx.selectFrom("accounting_periods").select("id").where("status", "!=", "open").where("starts_on", "<=", on).where("ends_on", ">=", on).executeTakeFirst();
  return shut ? today : on;
}

export async function takeOrderMoney(trx: Trx, log: Log, who: ItemWho, m: OrderMoney, today: string, rate: number, paymentRates: ReadonlyMap<string, number> = new Map()): Promise<void> {
  const settings = await lockBooks(trx);
  if (settings.books === "elsewhere") return;
  const since = settings.starts_on;
  // One order's money stays with the customer it was first posted to: the books keep what they posted, and a
  // payment only settles an invoice of the same customer. A merge or a corrected customer comes after that.
  const posted = m.deleted ? undefined : (await readItems(trx, { side: "receivable", order: m.orderId })).find((i) => i.party_id);
  const party = posted ? { id: posted.party_id, name: posted.party_name, address: posted.party_address } : { id: m.customer.id ?? null, name: m.customer.name?.trim() || (m.orderNumber ? `Customer of order ${m.orderNumber}` : "Customer"), address: m.customer.address ?? null };
  const base = { side: "receivable" as const, party, currency: m.currency, rate, order_ref: m.orderId };
  const round = (v: number) => roundMoneyAmount(v, m.currency);
  const about = m.orderNumber ? ` for order ${m.orderNumber}` : "";
  const mine = () => readItems(trx, { side: "receivable", order: m.orderId });

  // Goods that left stay a cost when their order is deleted: they are not back on the shelf.
  if (m.deleted) {
    for (const i of await mine()) await voidItem(trx, log, who, i.id, today, { unapply: true });
    return;
  }
  await takeGoodsCost(trx, log, who, m, since, today);

  // The invoice: posted once. One from before the books started may be among the opening balances.
  let invoice: OpenItem | undefined;
  if (m.invoice && m.invoice.total > 0) {
    const key = `sales:invoice:${m.invoice.id}`;
    if (m.invoice.date >= since) {
      await postItem(trx, log, who, {
        ...base, kind: "invoice", number: m.invoice.number, date: await openDay(trx, m.invoice.date, today), due_on: m.invoice.due ?? null, tax: m.invoice.tax,
        source: { kind: "sales:order", id: m.orderId }, sourceKey: key, offsets: [{ role: "sales_income", amount: m.invoice.subtotal }, { role: "sales_tax", amount: m.invoice.tax }],
      });
      invoice = (await mine()).find((i) => i.source_key === key);
    } else {
      await sameParty(trx, "receivable", party);
      invoice = (await readItems(trx, { side: "receivable", party: partyKey(party) })).find((i) => i.kind === "invoice" && i.number === m.invoice!.number);
    }
  }

  // Payments and refunds: what is new is posted, what was taken back is voided.
  const keep = new Set<string>();
  const money = async (kind: "payment" | "refund", key: string, v: { amount: number; date: string; method?: string | null }) => {
    keep.add(key);
    if (v.date < since || !(round(v.amount) > 0)) return;
    const moneyRate = m.currency === who.home ? 1 : paymentRates.get(v.date);
    if (moneyRate == null) throw new LedgerRefused("no_rate", `No payment exchange rate for ${m.currency} on ${v.date}.`, 400);
    await postItem(trx, log, who, { ...base, rate: moneyRate, kind, date: await openDay(trx, v.date, today), method: v.method ?? null, memo: `${kind === "payment" ? "Payment" : "Refund"}${about}, ${party.name}`, source: { kind: "sales:order", id: m.orderId }, sourceKey: key, offsets: [{ role: "bank", amount: v.amount }] });
  };
  for (const p of m.payments) await money("payment", `sales:payment:${p.id}`, p);
  for (const r of m.returns) if (r.refund > 0) await money("refund", `sales:refund:${r.id}`, { amount: r.refund, date: r.date });
  for (const i of await mine()) {
    if ((i.source_key?.startsWith("sales:payment:") || i.source_key?.startsWith("sales:refund:")) && !keep.has(i.source_key)) await voidItem(trx, log, who, i.id, today, { unapply: true });
  }

  // A compatibility concession settles receivables without inventing cash or reducing tax owed.
  const concessions = (await mine()).filter((i) => i.source_kind === "accounting:legacy-settlement");
  const targetSettlement = invoice && !m.cancelled ? round(m.legacySettlement ?? 0) : 0;
  const heldSettlement = round(concessions.reduce((n, i) => n + Number(i.total), 0));
  if (heldSettlement !== targetSettlement) {
    for (const i of concessions) await voidItem(trx, log, who, i.id, today, { unapply: true });
    if (targetSettlement > 0 && invoice) {
      const prior = await trx.selectFrom("accounting_items").select("id").where("order_ref", "=", m.orderId).where("source_kind", "=", "accounting:legacy-settlement").executeTakeFirst();
      const on = prior ? today : [invoice.item_date, ...m.payments.map((p) => p.date), ...m.returns.map((r) => r.date)].sort().at(-1)!;
      await postItem(trx, log, who, {
        ...base, rate: Number(invoice.fx_rate), kind: "credit", date: await openDay(trx, on, today),
        memo: `Legacy tax settlement${about}`, source: { kind: "accounting:legacy-settlement", id: m.orderId },
        offsets: [{ role: "sales_returns", amount: targetSettlement }],
      });
    }
  }

  // What came off the invoice: the goods that came back with their tax, or the
  // money given back when that is more; all of it once the order is cancelled.
  if (invoice && m.invoice) {
    const back = m.returns.filter((r) => r.date >= since);
    const taxed = m.invoice.subtotal > 0 ? m.invoice.total / m.invoice.subtotal : 1;
    const target = m.cancelled ? Number(invoice.total) : Math.min(Number(invoice.total), Math.max(round(back.reduce((n, r) => n + r.value, 0) * taxed), round(back.reduce((n, r) => n + r.refund, 0))));
    const credits = (await mine()).filter((i) => i.source_kind === "accounting:order-credit");
    let credited = round(credits.reduce((n, i) => n + Number(i.total), 0));
    while (credited > target && credits.length) {
      const last = credits.pop()!;
      await voidItem(trx, log, who, last.id, today, { unapply: true });
      credited = round(credited - Number(last.total));
    }
    const more = round(target - credited);
    if (more > 0) {
      const tax = round((more * m.invoice.tax) / m.invoice.total);
      const last = back.map((r) => r.date).sort().at(-1);
      await postItem(trx, log, who, {
        ...base, rate: Number(invoice.fx_rate), kind: "credit", number: await nextCreditNumber(trx), date: await openDay(trx, m.cancelled || !last ? today : last, today), tax,
        memo: `Credit note for ${m.invoice.number}, ${party.name}`, source: { kind: "accounting:order-credit", id: m.orderId }, offsets: [{ role: "sales_returns", amount: round(more - tax) }, { role: "sales_tax", amount: tax }],
      });
    }
  }

  // Match in this order: money already given back first, then the invoice.
  const now = await mine();
  if (invoice && !now.some((i) => i.id === invoice!.id)) now.push(invoice);
  const of = (kind: string) => now.filter((i) => i.kind === kind);
  for (const [owed, settles] of [["refund", "credit"], ["refund", "payment"], ["invoice", "payment"], ["invoice", "credit"]] as const) {
    for (const o of of(owed)) for (const s of of(settles)) {
      if (o.party_key === s.party_key) await applyItems(trx, log, who, { owed: o.id, settles: s.id, on: o.item_date });
    }
  }
}

/** Cost of goods sold for one order: what the books hold for it is brought to
 *  what the goods now out cost, so a retry posts nothing and stock that came
 *  back reverses its share. Goods that left before the books started are in
 *  the opening balances. */
async function takeGoodsCost(trx: Trx, log: Log, who: ItemWho, m: OrderMoney, since: string, today: string): Promise<void> {
  if (!m.goods) return;
  const counted = m.goods.filter((g) => g.on >= since);
  const want = roundMoneyAmount(counted.reduce((n, g) => n + g.cost, 0), who.home);
  const cogs = (await accountOfRole(trx, "cogs")).id;
  const held = await sql<{ at: string | null }>`
    select sum(l.home_debit - l.home_credit) as at from accounting_lines l join accounting_entries e on e.id = l.entry_id
     where e.source_kind = 'sales:order-goods' and e.source_id = ${m.orderId} and l.account_id = ${cogs}`.execute(trx);
  const move = roundMoneyAmount(want - Number(held.rows[0]?.at ?? 0), who.home);
  if (!move) return;
  const first = counted.map((g) => g.on).sort()[0];
  const stock = { role: "inventory_asset" as const, ...(move > 0 ? { credit: move } : { debit: -move }) };
  const sold = { role: "cogs" as const, ...(move > 0 ? { debit: move } : { credit: -move }) };
  await postEntry(trx, log, {
    ...who, date: await openDay(trx, held.rows[0]?.at == null && first ? first : today, today), currency: who.home, kind: "goods", source: { kind: "sales:order-goods", id: m.orderId },
    memo: `${move > 0 ? "Cost of goods sold" : "Goods back on the shelf"}${m.orderNumber ? `, order ${m.orderNumber}` : ""}`,
    lines: [sold, stock],
  });
}

export async function nextCreditNumber(trx: Trx): Promise<string> {
  const s = await lockBooks(trx);
  await trx.updateTable("accounting_settings").set({ last_credit_no: s.last_credit_no + 1 }).where("id", "=", 1).execute();
  return `CN-${String(s.last_credit_no + 1).padStart(4, "0")}`;
}

export function registerOrderMoney(): void {
  // SAYS-WHY: every entry the books make says in its memo what it is for (postEntry in ledger.ts).
  keepAccountingEvent(ORDER_MONEY_EVENT, async (payload) => {
    const m = OrderMoney.parse(payload);
    if (!(await accountingOn(m.orgId))) return;
    const home = await platform().money.currency(m.orgId);
    const today = await platform().accounts.dayFor(null);
    const rate = m.currency === home ? 1 : await rateOn(m.orgId, m.currency, home, m.invoice?.date ?? today);
    const db = (await platform().tenants.getDb(m.orgId)) as Db;
    const settings = await db.selectFrom("accounting_settings").select(["starts_on", "books"]).where("id", "=", 1).executeTakeFirstOrThrow();
    const paymentRates = new Map<string, number>();
    if (!m.deleted && settings.books !== "elsewhere") {
      const dates = [...m.payments.filter((p) => p.amount > 0), ...m.returns.filter((r) => r.refund > 0)].map((v) => v.date).filter((date) => date >= settings.starts_on);
      for (const date of new Set(dates)) paymentRates.set(date, await rateOn(m.orgId, m.currency, home, date));
    }
    const who = { orgId: m.orgId, userId: null };
    await change(db, who, (trx, log) => takeOrderMoney(trx, log, { ...who, home }, m, today, rate, paymentRates));
  });
}
