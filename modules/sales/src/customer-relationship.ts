// A customer as a relationship: the people to talk to, the places to send to,
// what was said and who has to pick it up again, and one answer to "where do
// we stand with them" that reads the orders, documents and money Sales already
// keeps. Nothing here copies an order's figures: the money is orderMoney, the
// one answer the order page uses.

import { countOf } from "@cobblr/platform-contract/plural";
import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { arrivedEverywhere, daysUntil, isRealDay } from "@cobblr/platform-contract/day";
import { byName } from "@cobblr/platform-contract/name-order";
import { addMoney, formatStoredMoney, roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { CustomerNoteKind, SalesDB } from "./db.js";
import { readsPaid } from "./reads-paid.js";
import { moneyOfOrders } from "./returns.js";
import { invoicedOrderIds, owedClass, OWED_MEANS } from "./owed.js";

export class CustomerRefused extends Error {
  constructor(message: string, readonly status = 400, readonly code = "invalid") { super(message); }
}

type Db = Kysely<SalesDB>;
const text = (v: string | null | undefined) => (v === undefined || v === null || v.trim() === "" ? null : v.trim());

export interface ContactInput { name?: string; role?: string | null; email?: string | null; phone?: string | null; is_primary?: boolean; notes?: string | null }

async function mustHave(db: Db, customerId: string): Promise<void> {
  if (!await db.selectFrom("sales_customers").select("id").where("id", "=", customerId).executeTakeFirst()) throw new CustomerRefused("That customer is not here.", 404, "not_found");
}

export async function addContact(db: Db, customerId: string, input: ContactInput) {
  await mustHave(db, customerId);
  const name = text(input.name);
  if (!name) throw new CustomerRefused("A contact needs a name.");
  return db.transaction().execute(async (trx) => {
    // Two first contacts at once must not both read "first": one at a time for a customer.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`sales:contacts:${customerId}`}, 0))`.execute(trx);
    const first = !await trx.selectFrom("sales_customer_contacts").select("id").where("customer_id", "=", customerId).executeTakeFirst();
    // The first person on a customer is the one who gets the paper.
    const primary = first || input.is_primary === true;
    if (primary) await trx.updateTable("sales_customer_contacts").set({ is_primary: false }).where("customer_id", "=", customerId).execute();
    return trx.insertInto("sales_customer_contacts").values({ customer_id: customerId, name, role: text(input.role), email: text(input.email), phone: text(input.phone), is_primary: primary, notes: text(input.notes) }).returningAll().executeTakeFirstOrThrow();
  });
}

export async function changeContact(db: Db, customerId: string, contactId: string, input: ContactInput) {
  return db.transaction().execute(async (trx) => {
    const had = await trx.selectFrom("sales_customer_contacts").selectAll().where("id", "=", contactId).where("customer_id", "=", customerId).forUpdate().executeTakeFirst();
    if (!had) throw new CustomerRefused("That contact is not on this customer.", 404, "not_found");
    const set: Record<string, unknown> = { updated_at: new Date() };
    if (input.name !== undefined) { const n = text(input.name); if (!n) throw new CustomerRefused("A contact needs a name."); set.name = n; }
    for (const k of ["role", "email", "phone", "notes"] as const) if (input[k] !== undefined) set[k] = text(input[k]);
    if (input.is_primary === true) await trx.updateTable("sales_customer_contacts").set({ is_primary: false }).where("customer_id", "=", customerId).execute();
    if (input.is_primary !== undefined) set.is_primary = input.is_primary;
    return trx.updateTable("sales_customer_contacts").set(set as never).where("id", "=", contactId).returningAll().executeTakeFirstOrThrow();
  });
}

export async function removeContact(db: Db, customerId: string, contactId: string): Promise<void> {
  const gone = await db.deleteFrom("sales_customer_contacts").where("id", "=", contactId).where("customer_id", "=", customerId).returning("id").executeTakeFirst();
  if (!gone) throw new CustomerRefused("That contact is not on this customer.", 404, "not_found");
}

export interface AddressInput { kind?: "billing" | "shipping" | "other"; label?: string | null; address?: string; is_default?: boolean }

export async function addAddress(db: Db, customerId: string, input: AddressInput) {
  await mustHave(db, customerId);
  const address = text(input.address);
  if (!address) throw new CustomerRefused("An address needs its lines.");
  const kind = input.kind ?? "shipping";
  return db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`sales:addresses:${customerId}`}, 0))`.execute(trx);
    const first = !await trx.selectFrom("sales_customer_addresses").select("id").where("customer_id", "=", customerId).where("kind", "=", kind).executeTakeFirst();
    const def = first || input.is_default === true;
    if (def) await trx.updateTable("sales_customer_addresses").set({ is_default: false }).where("customer_id", "=", customerId).where("kind", "=", kind).execute();
    return trx.insertInto("sales_customer_addresses").values({ customer_id: customerId, kind, label: text(input.label), address, is_default: def }).returningAll().executeTakeFirstOrThrow();
  });
}

export async function changeAddress(db: Db, customerId: string, addressId: string, input: AddressInput) {
  return db.transaction().execute(async (trx) => {
    const had = await trx.selectFrom("sales_customer_addresses").selectAll().where("id", "=", addressId).where("customer_id", "=", customerId).forUpdate().executeTakeFirst();
    if (!had) throw new CustomerRefused("That address is not on this customer.", 404, "not_found");
    const kind = input.kind ?? had.kind;
    const set: Record<string, unknown> = { updated_at: new Date(), kind };
    if (input.address !== undefined) { const a = text(input.address); if (!a) throw new CustomerRefused("An address needs its lines."); set.address = a; }
    if (input.label !== undefined) set.label = text(input.label);
    if (input.is_default === true) await trx.updateTable("sales_customer_addresses").set({ is_default: false }).where("customer_id", "=", customerId).where("kind", "=", kind).execute();
    // Moving to another kind leaves the old kind's default behind, so this one starts as no default there.
    if (input.is_default !== undefined) set.is_default = input.is_default;
    else if (kind !== had.kind) set.is_default = false;
    return trx.updateTable("sales_customer_addresses").set(set as never).where("id", "=", addressId).returningAll().executeTakeFirstOrThrow();
  });
}

export async function removeAddress(db: Db, customerId: string, addressId: string): Promise<void> {
  const gone = await db.deleteFrom("sales_customer_addresses").where("id", "=", addressId).where("customer_id", "=", customerId).returning("id").executeTakeFirst();
  if (!gone) throw new CustomerRefused("That address is not on this customer.", 404, "not_found");
}

export type CustomerAddition = "contact" | "address" | "note";

/** The way back for one add (the assistant's Undo): the row goes, and the primary contact or default address it
 *  displaced is that again. A row somebody has since changed is left, because removing it would lose their change. */
export async function takeBackAddition(db: Db, customerId: string, what: CustomerAddition, id: string, displacedId?: string | null): Promise<void> {
  const changedSince = new CustomerRefused("It has been changed since it was added, so it stays. Remove it on the customer page if you still want to.", 409, "changed_since");
  await db.transaction().execute(async (trx) => {
    if (what === "note") {
      const row = await trx.selectFrom("sales_customer_notes").select("follow_up_done_at").where("id", "=", id).where("customer_id", "=", customerId).forUpdate().executeTakeFirst();
      if (!row) return;
      if (row.follow_up_done_at) throw changedSince;
      await trx.deleteFrom("sales_customer_notes").where("id", "=", id).execute();
      return;
    }
    if (what === "contact") {
      await sql`select pg_advisory_xact_lock(hashtextextended(${`sales:contacts:${customerId}`}, 0))`.execute(trx);
      const row = await trx.selectFrom("sales_customer_contacts").selectAll().where("id", "=", id).where("customer_id", "=", customerId).forUpdate().executeTakeFirst();
      if (!row) return;
      if (new Date(row.updated_at as never).getTime() > new Date(row.created_at as never).getTime()) throw changedSince;
      await trx.deleteFrom("sales_customer_contacts").where("id", "=", id).execute();
      if (!row.is_primary) return;
      const left = await trx.selectFrom("sales_customer_contacts").select("id").where("customer_id", "=", customerId).orderBy("created_at").execute();
      const next = left.find((r) => r.id === displacedId) ?? left[0];
      if (next) await trx.updateTable("sales_customer_contacts").set({ is_primary: true }).where("id", "=", next.id).execute();
      return;
    }
    await sql`select pg_advisory_xact_lock(hashtextextended(${`sales:addresses:${customerId}`}, 0))`.execute(trx);
    const row = await trx.selectFrom("sales_customer_addresses").selectAll().where("id", "=", id).where("customer_id", "=", customerId).forUpdate().executeTakeFirst();
    if (!row) return;
    if (new Date(row.updated_at as never).getTime() > new Date(row.created_at as never).getTime()) throw changedSince;
    await trx.deleteFrom("sales_customer_addresses").where("id", "=", id).execute();
    if (!row.is_default) return;
    const left = await trx.selectFrom("sales_customer_addresses").select("id").where("customer_id", "=", customerId).where("kind", "=", row.kind).orderBy("created_at").execute();
    const next = left.find((r) => r.id === displacedId) ?? left[0];
    if (next) await trx.updateTable("sales_customer_addresses").set({ is_default: true }).where("id", "=", next.id).execute();
  });
}

export interface NoteInput { kind?: CustomerNoteKind; body?: string; follow_up_on?: string | null }
export interface Author { id: string | null; name: string | null }
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function addNote(db: Db, customerId: string, input: NoteInput, by: Author) {
  await mustHave(db, customerId);
  const body = text(input.body);
  if (!body) throw new CustomerRefused("A note needs words.");
  const day = text(input.follow_up_on);
  if (day && !(DAY.test(day) && isRealDay(day))) throw new CustomerRefused("The follow-up day has to be a date like 2026-03-14.");
  return db.insertInto("sales_customer_notes").values({ customer_id: customerId, kind: input.kind ?? "note", body, author_id: by.id, author_name: by.name, follow_up_on: day }).returningAll().executeTakeFirstOrThrow();
}

/** Done, or not done after all. */
export async function setFollowUpDone(db: Db, customerId: string, noteId: string, done: boolean) {
  const row = await db.updateTable("sales_customer_notes").set({ follow_up_done_at: done ? new Date() : null }).where("id", "=", noteId).where("customer_id", "=", customerId).where("follow_up_on", "is not", null).returningAll().executeTakeFirst();
  if (!row) throw new CustomerRefused("That note has no follow-up to mark.", 404, "not_found");
  return row;
}

export interface Standing {
  /** What the customer owes now, in the shop's currency: invoiced and not yet paid. */
  owed: number;
  /** Made and not yet invoiced. */
  made_not_invoiced: number;
  /** Confirmed, not yet made and not yet invoiced. */
  on_order: number;
  /** Owed, made and not invoiced, and on order together: what the limit is held against. */
  credit_used: number;
  /** One sentence on what "owed" counts, for the screen. */
  means: string;
  currency: string;
  credit_limit: number | null;
  /** True when the credit used has reached the limit, so the next order passes it. */
  at_limit: boolean;
  /** True when the credit used passes the limit. */
  over_credit: boolean;
  /** How far over, or null. */
  over_by: number | null;
}

/** What the customer could end up not paying against what they may owe. A limit of nothing is a limit of nothing. */
export function standing(owedByCurrency: ReadonlyArray<{ currency: string; owed: number }>, limit: number | null, shopCurrency: string, madeNotInvoiced = 0, onOrder = 0): Standing {
  const owed = roundMoneyAmount(owedByCurrency.filter((o) => o.currency === shopCurrency).reduce((n, o) => addMoney(n, o.owed, shopCurrency), 0), shopCurrency);
  const used = roundMoneyAmount(addMoney(addMoney(owed, madeNotInvoiced, shopCurrency), onOrder, shopCurrency), shopCurrency);
  const over = limit !== null && used > limit;
  return { owed, made_not_invoiced: roundMoneyAmount(madeNotInvoiced, shopCurrency), on_order: roundMoneyAmount(onOrder, shopCurrency), credit_used: used, means: OWED_MEANS, currency: shopCurrency, credit_limit: limit, at_limit: limit !== null && used > 0 && used >= limit, over_credit: over, over_by: over ? roundMoneyAmount(used - limit!, shopCurrency) : null };
}

type OrderForCredit = { id: string; status: string };

/** A customer's orders sorted into what is owed (per currency), made and not invoiced, and on order. */
async function creditOf(db: Db, orders: ReadonlyArray<OrderForCredit>, money: ReadonlyMap<string, { owed: number; currency: string }>, shopCurrency: string) {
  const invoiced = await invoicedOrderIds(db, orders.map((o) => o.id));
  const owedBy = new Map<string, number>();
  let madeNotInvoiced = 0;
  let onOrder = 0;
  for (const o of orders) {
    const m = money.get(o.id)!;
    const k = owedClass(o.status, invoiced.has(o.id), m.owed);
    if (k === "owed") owedBy.set(m.currency, addMoney(owedBy.get(m.currency) ?? 0, m.owed, m.currency));
    // Another currency is never added to a limit kept in the shop's.
    else if (m.currency === shopCurrency && k === "made-not-invoiced") madeNotInvoiced = addMoney(madeNotInvoiced, m.owed, shopCurrency);
    else if (m.currency === shopCurrency && k === "on-order") onOrder = addMoney(onOrder, m.owed, shopCurrency);
  }
  return { owedByCurrency: [...owedBy].map(([currency, owed]) => ({ currency, owed: roundMoneyAmount(owed, currency) })), madeNotInvoiced, onOrder };
}

/** The sentence a person is told when an order leaves its customer over their limit, or null. A warning, never a refusal: the shop decides.
 *  `confirming` names a quote to count as if it were confirmed, so the order's page can say so before the person does it. */
async function creditWarningDetails(db: Db, customerId: string | null | undefined, shopCurrency: string, confirming?: string): Promise<string | null> {
  if (!customerId) return null;
  const c = await db.selectFrom("sales_customers").select(["name", "credit_limit"]).where("id", "=", customerId).executeTakeFirst();
  if (!c || c.credit_limit === null) return null;
  const rows = await db.selectFrom("sales_orders").selectAll().select([readsPaid.as("paid")]).where("customer_id", "=", customerId).where("status", "!=", "cancelled").execute();
  const orders = rows.map((o) => (o.id === confirming && o.status === "draft" ? { ...o, status: "confirmed" as const } : o));
  const money = await moneyOfOrders(db, orders, shopCurrency);
  const credit = await creditOf(db, orders, money, shopCurrency);
  const st = standing(credit.owedByCurrency, Number(c.credit_limit), shopCurrency, credit.madeNotInvoiced, credit.onOrder);
  if (!st.over_credit) return null;
  const say = (n: number) => formatStoredMoney(n, "amount", { currency: shopCurrency }) ?? `${n} ${shopCurrency}`;
  const opening = confirming ? `Confirming this order would put ${c.name} over their credit limit` : `${c.name} is over their credit limit`;
  return `${opening} by ${say(st.over_by!)}. ${say(st.credit_used)} of ${say(st.credit_limit!)}: ${say(st.owed)} owed, ${say(st.made_not_invoiced)} made and not invoiced, ${say(st.on_order)} on order. Check before taking another job.`;
}

export async function creditWarningFor(db: Db, customerId: string | null | undefined, shopCurrency: string, confirming?: string): Promise<string | null> {
  const { warning, ids } = await platform().recordAccess.enforcingRead(null, db, async (systemDb) => ({
    warning: await creditWarningDetails(systemDb as Db, customerId, shopCurrency, confirming),
    ids: customerId ? (await (systemDb as Db).selectFrom("sales_orders").select("id").where("customer_id", "=", customerId).where("status", "!=", "cancelled").execute()).map((row) => row.id) : [],
  }));
  if (!warning) return null;
  const hidden = await platform().recordAccess.unreadableFields();
  const creditFields = ["name", "credit_limit", "unit_price", "price_basis", "qty", "total", "net_total", "net_tax", "owed", "paid", "currency", "amount", "credit_used", "over_by", "made_not_invoiced", "on_order", "subtotal", "tax", "tax_rate", "gross", "refunded", "paid_amount", "returned_value", "tax_taken_as_paid", "qty_returned"];
  if (!creditFields.some((field) => hidden.has(field))) {
    const visible = customerId ? await db.selectFrom("sales_orders").select("id").where("customer_id", "=", customerId).where("status", "!=", "cancelled").execute() : [];
    const seen = new Set(visible.map((row) => row.id));
    const customer = customerId ? await db.selectFrom("sales_customers").select("id").where("id", "=", customerId).executeTakeFirst() : null;
    if (customer && ids.every((id) => seen.has(id))) return warning;
  }
  return "This customer needs a credit review before another job is accepted. Ask a workspace owner or someone allowed to review customer credit.";
}

const OPEN = ["draft", "confirmed", "fulfilled", "shipped"] as const;

export async function relationshipOf(db: Db, customerId: string, shopCurrency: string, today: string) {
  const customer = await db.selectFrom("sales_customers").selectAll().where("id", "=", customerId).executeTakeFirst();
  if (!customer) throw new CustomerRefused("That customer is not here.", 404, "not_found");
  const [contacts, addresses, notes, orders] = await Promise.all([
    db.selectFrom("sales_customer_contacts").selectAll().where("customer_id", "=", customerId).orderBy("is_primary", "desc").orderBy(byName("name")).execute(),
    db.selectFrom("sales_customer_addresses").selectAll().where("customer_id", "=", customerId).orderBy("kind").orderBy("is_default", "desc").orderBy("created_at").execute(),
    db.selectFrom("sales_customer_notes").selectAll().where("customer_id", "=", customerId).orderBy("created_at", "desc").execute(),
    db.selectFrom("sales_orders").selectAll().select([readsPaid.as("paid"), sql<string | null>`due_date::text`.as("due_date"), sql<string | null>`order_date::text`.as("order_date")]).where("customer_id", "=", customerId).orderBy(sql`sales_orders.order_date desc nulls last`).orderBy("created_at", "desc").execute(),
  ]);
  const money = await moneyOfOrders(db, orders, shopCurrency);
  const live = orders.filter((o) => o.status !== "cancelled");
  const credit = await creditOf(db, live, money, shopCurrency);
  const owed_by_currency = credit.owedByCurrency;
  const orderRow = (o: (typeof orders)[number]) => ({
    id: o.id, order_number: o.order_number, status: o.status, order_date: o.order_date, due_date: o.due_date,
    shipped_at: o.shipped_at, tracking_number: o.tracking_number, carrier: o.carrier,
    total: money.get(o.id)!.net_total, owed: money.get(o.id)!.owed, currency: money.get(o.id)!.currency,
    late: !!o.due_date && (OPEN as readonly string[]).includes(o.status) && o.status !== "shipped" && o.status !== "draft" && daysUntil(o.due_date, today) < 0,
  });
  const documents = orders.length
    ? await db.selectFrom("sales_order_documents as d").innerJoin("sales_orders as o", "o.id", "d.order_id").select(["d.id", "d.order_id", "d.kind", "d.number", "d.revision", "d.created_at", "o.order_number"]).where("o.customer_id", "=", customerId).orderBy("d.created_at", "desc").limit(100).execute()
    : [];
  const complaints = notes.filter((n) => n.kind === "complaint");
  const open = notes.filter((n) => n.follow_up_on && !n.follow_up_done_at).sort((a, b) => String(a.follow_up_on).localeCompare(String(b.follow_up_on)));
  return {
    customer: { ...customer, credit_limit: customer.credit_limit === null ? null : Number(customer.credit_limit) },
    contacts, addresses, notes,
    follow_ups: open.map((n) => ({ ...n, overdue: daysUntil(n.follow_up_on!, today) < 0 })),
    complaints,
    open_orders: live.filter((o) => o.status !== "closed").map(orderRow),
    recent_orders: orders.slice(0, 25).map(orderRow),
    documents: documents.map((d) => ({ ...d, kind: d.kind })),
    shipments: orders.filter((o) => o.tracking_number || o.shipped_at).slice(0, 25).map((o) => ({ order_id: o.id, order_number: o.order_number, carrier: o.carrier, tracking_number: o.tracking_number, shipped_at: o.shipped_at })),
    owed_by_currency,
    standing: standing(owed_by_currency, customer.credit_limit === null ? null : Number(customer.credit_limit), shopCurrency, credit.madeNotInvoiced, credit.onOrder),
    order_count: orders.length,
  };
}

export const FOLLOW_UP_EVENT = "sales.customer.follow_up";
export const FOLLOW_UP_PASS = "sales.customer-follow-up";

const FOLLOW_UP_WORDS = "Follow up with ";
const FOLLOW_UPS_NAMED = 5;
const followUpsMessage = (messages: readonly string[]): string => {
  const named = messages.slice(0, FOLLOW_UPS_NAMED).map((m) => `- ${m.startsWith(FOLLOW_UP_WORDS) ? m.slice(FOLLOW_UP_WORDS.length) : m}`);
  const more = messages.length - named.length;
  return [`Due now: ${countOf(messages.length, "customer follow-up")}`, ...named, ...(more > 0 ? [`and ${more} more`] : [])].join("\n");
};

/** Save due reminders with their recipients, then retry unfinished deliveries. */
export async function remindFollowUps(db: Db, orgId: string, now: Date): Promise<{ reminded: number }> {
  const today = arrivedEverywhere(now);
  const rows = await db.selectFrom("sales_customer_notes as n").innerJoin("sales_customers as c", "c.id", "n.customer_id")
    .select(["n.id", "n.customer_id", "n.body", "n.follow_up_on", "c.name as customer_name"])
    .where("n.follow_up_on", "is not", null).where("n.follow_up_done_at", "is", null).where("n.follow_up_on", "<=", sql<string>`${today}::date`)
    .where((eb) => eb.or([eb("n.follow_up_reminded_for", "is", null), eb("n.follow_up_reminded_for", "!=", sql<string>`n.follow_up_on`)]))
    .orderBy("n.follow_up_on").limit(200).execute();
  const audience = await platform().notifications.audienceFor(orgId, FOLLOW_UP_EVENT);
  let reminded = 0;
  const batch = randomUUID();
  for (const r of rows) {
    if (!audience.length) break;
    await db.transaction().execute(async (trx) => {
      const claimed = await trx.updateTable("sales_customer_notes").set({ follow_up_reminded_for: r.follow_up_on }).where("id", "=", r.id).where("follow_up_done_at", "is", null)
        .where((eb) => eb.or([eb("follow_up_reminded_for", "is", null), eb("follow_up_reminded_for", "!=", r.follow_up_on!)])).returning("id").executeTakeFirst();
      if (!claimed) return;
      for (const userId of audience) {
        await trx.insertInto("sales_follow_up_deliveries").values({ note_id: r.id, customer_id: r.customer_id, user_id: userId, batch, reminder_day: r.follow_up_on!, message: `${FOLLOW_UP_WORDS}${r.customer_name}: ${r.body.slice(0, 90)}` }).execute();
      }
      reminded++;
    });
  }
  let failure: unknown;
  // A channel that stays broken (closed messages, a dead address) is tried for three days; the inbox has the reminder from the first.
  const retrySince = new Date(now.getTime() - 3 * 86_400_000).toISOString().slice(0, 10);
  // One message for each person and pass, however many are due: twenty customers on one morning are one buzz on a phone.
  const groups = await db.selectFrom("sales_follow_up_deliveries").select(["batch", "user_id"]).where("delivered", "=", false).groupBy(["batch", "user_id"]).orderBy("batch").orderBy("user_id").execute();
  for (const group of groups) {
    try {
      await db.transaction().execute(async (trx) => {
        const waiting = trx.selectFrom("sales_follow_up_deliveries").where("batch", "=", group.batch).where("user_id", "=", group.user_id).where("delivered", "=", false);
        const held = await waiting.select("id").orderBy("id").limit(1).forUpdate().skipLocked().executeTakeFirst();
        if (!held) return;
        const jobs = await waiting.selectAll().select(sql<string>`reminder_day::text`.as("day")).orderBy("sales_follow_up_deliveries.reminder_day").orderBy("id").execute();
        const newest = jobs.at(-1)!.day;
        const one = jobs.length === 1 ? jobs[0]! : null;
        const link = one ? await platform().entities.recordAddressForEntity(orgId, "sales:customer", one.customer_id) : "/sales/customers";
        // dispatch-per-row-ok: each turn is one person's whole list, never one reminder.
        await platform().notifications.dispatch({
          orgId, userId: group.user_id, eventType: FOLLOW_UP_EVENT, module: "sales",
          idempotencyKey: `sales-follow-up:${group.batch}:${group.user_id}`, retryIncomplete: newest >= retrySince,
          ...(one ? { entityType: "customer", entityId: one.customer_id } : {}),
          triggeredBy: "schedule", subjectDay: newest,
          subjects: jobs.map((j) => ({ kind: "sales:customer", id: j.customer_id, question: `follow-up:${j.note_id}`, line: j.message })),
          message: one ? one.message : followUpsMessage(jobs.map((j) => j.message)),
          ...(link ? { link_url: link } : { no_link_reason: "The customer has no registered page." }),
        });
        await trx.updateTable("sales_follow_up_deliveries").set({ delivered: true }).where("id", "in", jobs.map((j) => j.id)).execute();
      });
    } catch (err) { failure = err; }
  }
  if (failure) throw failure;
  return { reminded };
}

export function jobsForCustomer<T extends { fields?: Record<string, unknown> | null }>(jobs: readonly T[], customerId: string): T[] {
  return jobs.filter((job) => job.fields?.customer_id === customerId).slice(0, 50);
}

export async function linkedJobsForCustomer(orgId: string, customerId: string, viewer: { userId?: string; role?: string }) {
  const found = await platform().entities.listAll(orgId, "estimates:job", { filter: { customer_id: customerId } }, viewer).catch(() => null);
  return jobsForCustomer(found?.items ?? [], customerId);
}
