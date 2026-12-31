import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// An estimate's life: a draft priced from the live rates, quoted to the
// customer through Sales with its prices kept, accepted into a confirmed
// order and a job. One body each, shared by the routes and the actions.

import { randomUUID } from "node:crypto";
import { sql, type Kysely, type RawBuilder, type Selectable } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { dayText, jsonb, nextNumber, nextVersion, type EstimatesDB, type EstimatesTable } from "./db.js";
import { ask, must, type Who } from "./doors.js";
import { priceQuantity, ratesFrom, whatIsMissing, type Priceable, type QuantityPrice } from "./pricing.js";
import { gone, Refusal } from "./refusal.js";
import { withLineIds, type EstimateInput, type Operation } from "./schema.js";
import { workCentres } from "./work-centres.js";
import { learnedFrom } from "./comparison.js";

type Db = Kysely<EstimatesDB>;
export type EstimateRow = Selectable<EstimatesTable>;

export const numbersOf = (r: EstimateRow) => ({
  ...r,
  scrap_pct: Number(r.scrap_pct), markup_pct: Number(r.markup_pct), minimum_charge: Number(r.minimum_charge),
  quoted_qty: r.quoted_qty === null ? null : Number(r.quoted_qty), accepted_qty: r.accepted_qty === null ? null : Number(r.accepted_qty),
});

export async function getEstimate(db: Db, id: string): Promise<EstimateRow> {
  const row = await db.selectFrom("estimates_estimates").selectAll().select(dayText("valid_until")).where("id", "=", id).executeTakeFirst();
  if (!row) throw gone("estimate");
  return row;
}

type Rates = ReturnType<typeof ratesFrom>;
/** What it costs and sells for at each quantity, and what stops it being quoted. */
export async function priced(db: Db, row: EstimateRow, who?: Who, known?: Rates): Promise<{ prices: QuantityPrice[]; missing: string[] }> {
  if (row.priced) return { prices: row.priced, missing: [] };
  const rates = known ?? ratesFrom(await workCentres(db, { who }));
  const e: Priceable = numbersOf(row);
  return { prices: row.quantities.map((q) => priceQuantity(e, q, rates)), missing: whatIsMissing(row, rates) };
}

const LINES = ["operations", "materials", "services", "charges"] as const;
type Jsonb = (typeof LINES)[number] | "quantities";
/** Request fields as columns: jsonb where they are, every line with its id. */
function columns<T extends Partial<EstimateInput>>(input: T): Omit<T, Jsonb> & Partial<Record<Jsonb, RawBuilder<unknown>>> {
  const { operations, materials, services, charges, quantities, ...plain } = input;
  const out: Partial<Record<Jsonb, RawBuilder<unknown>>> = {};
  const lines = { operations, materials, services, charges };
  for (const k of LINES) if (lines[k]) out[k] = jsonb(withLineIds(lines[k] as Array<{ id?: string }>, randomUUID));
  if (quantities) out.quantities = jsonb(quantities);
  return { ...(plain as unknown as Omit<T, Jsonb>), ...out };
}

/** A new row's columns: what the request left out is stored empty. */
function newColumns(input: Omit<EstimateInput, "metadata">) {
  return {
    ...columns(input),
    superseded_by: null, order_id: null, order_line_id: null,
    customer_id: input.customer_id ?? null, customer_name: input.customer_name ?? null, customer_email: input.customer_email ?? null, customer_po: input.customer_po ?? null,
    part_id: input.part_id ?? null, part_number: input.part_number ?? null, description: input.description ?? null, notes: input.notes ?? null,
  };
}

export async function createEstimate(db: Db, who: Who, input: EstimateInput, from?: EstimateRow["copied_from"]): Promise<EstimateRow> {
  const currency = await platform().money.currency(who.orgId);
  if (input.markup_pct === undefined && !from && input.markup_mode !== "margin") {
    const defaults = await ask(who, "builds:estimate-markup", {});
    const settings = defaults.data as { markup_pct?: number } | undefined;
    input = { ...input, markup_pct: defaults.ok && typeof settings?.markup_pct === "number" ? settings.markup_pct : 0 };
  }
  const row = await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    const id = randomUUID();
    const { metadata, ...rest } = input;
    const made = await trx.insertInto("estimates_estimates").values({
      ...newColumns(rest), id, family_id: id, number: await nextNumber(trx, "estimate"), currency,
      ...(metadata ? { metadata: jsonb(metadata) } : {}), ...(from ? { copied_from: jsonb(from) } : {}),
    }).returningAll().executeTakeFirstOrThrow();
    await log({ orgId: who.orgId, userId: who.userId, action: "estimate_created", ref: { module: "estimates", entityType: "estimate", entityId: id }, diff: { name: made.part_name, number: made.number } });
    return made;
  });
  // event-loss-ok: The quote or job is stored and floor work uses its explicit actions; this optional notice does not accept a quote or record output.
  await platform().events.emit("estimates.estimate.created", { orgId: who.orgId, estimateId: row.id, number: row.number, userId: who.userId });
  return getEstimate(db, row.id);
}

/** What stays editable once a customer has been given the price. */
const AFTER_QUOTE = new Set(["notes", "metadata", "customer_po"]);

export async function updateEstimate(db: Db, who: Who, id: string, patch: Partial<EstimateInput>): Promise<EstimateRow> {
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    const before = await trx.selectFrom("estimates_estimates").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!before) throw gone("estimate");
    const changed = Object.keys(patch).filter((k) => patch[k as keyof EstimateInput] !== undefined);
    if (before.status !== "draft" && changed.some((k) => !AFTER_QUOTE.has(k))) {
      throw new Refusal("already_quoted", `${before.number} was ${before.status}, so its price stays as the customer saw it. Make a new version to change it.`);
    }
    if ((patch.markup_mode ?? before.markup_mode) === "margin" && (patch.markup_pct ?? Number(before.markup_pct)) >= 100) throw new Refusal("margin_too_high", "A margin is below 100 percent.", 400);
    await trx.updateTable("estimates_estimates").set(withMetadataMerged({ ...columns(patch), updated_at: new Date() }) as never).where("id", "=", id).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "estimate_updated", ref: { module: "estimates", entityType: "estimate", entityId: id }, diff: patch as Record<string, unknown>, before });
  });
  return getEstimate(db, id);
}

export async function deleteEstimate(db: Db, who: Who, id: string): Promise<void> {
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    const row = await trx.selectFrom("estimates_estimates").select(["id", "number", "part_name", "status"]).where("id", "=", id).forUpdate().executeTakeFirst();
    if (!row) throw gone("estimate");
    const job = await trx.selectFrom("estimates_jobs").select("number").where("estimate_id", "=", id).executeTakeFirst();
    if (job) throw new Refusal("has_a_job", `${row.number} is the plan of job ${job.number}, so it stays.`);
    await trx.deleteFrom("estimates_estimates").where("id", "=", id).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "estimate_deleted", ref: { module: "estimates", entityType: "estimate", entityId: id }, diff: { name: row.part_name, number: row.number } });
  });
}

/** The lines of a quoted estimate carry the rates it was quoted at; a copy prices at today's. */
const withoutRates = (ops: readonly Operation[]) => ops.map(({ rates: _rates, ...o }) => o as Operation);
const body = (row: EstimateRow): EstimateInput => {
  const n = numbersOf(row);
  return {
    part_name: n.part_name, part_id: n.part_id, part_number: n.part_number, customer_part: n.customer_part, description: n.description,
    customer_id: n.customer_id, customer_name: n.customer_name, customer_email: n.customer_email,
    quantities: n.quantities, operations: withoutRates(n.operations), materials: n.materials, services: n.services, charges: n.charges,
    scrap_pct: n.scrap_pct, markup_mode: n.markup_mode, markup_pct: n.markup_pct, minimum_charge: n.minimum_charge, notes: n.notes,
  };
};

/** The same estimate again, open to change; the version it replaces stays as it was. */
export async function newVersion(db: Db, who: Who, id: string): Promise<EstimateRow> {
  const made = await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    const old = await trx.selectFrom("estimates_estimates").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!old) throw gone("estimate");
    if (old.superseded_by) throw new Refusal("superseded", `${old.number} already has a newer version. Open that one.`);
    if (old.status === "accepted") throw new Refusal("accepted", `${old.number} was accepted. Copy it to a new estimate instead.`);
    const next = randomUUID();
    const { metadata: _m, ...rest } = body(old);
    const version = await nextVersion(trx, old.family_id);
    // check-then-insert: the family's counter is locked by nextVersion, so no two asks get one number.
    await trx.insertInto("estimates_estimates").values({ ...newColumns(rest), id: next, family_id: old.family_id, number: old.number, version, currency: old.currency, metadata: jsonb(old.metadata) }).execute();
    await trx.updateTable("estimates_estimates").set({ superseded_by: next, updated_at: new Date() }).where("id", "=", id).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "estimate_created", ref: { module: "estimates", entityType: "estimate", entityId: next }, diff: { name: old.part_name, number: old.number, version } });
    return next;
  });
  return getEstimate(db, made);
}

export async function copyEstimate(db: Db, who: Who, id: string): Promise<EstimateRow> {
  const old = await getEstimate(db, id);
  return createEstimate(db, who, body(old), { kind: "estimate", id: old.id, label: `${old.number} v${old.version}` });
}

/** A new estimate for the part a job made, with the times and materials the job really took. */
export async function estimateFromJob(db: Db, who: Who, jobId: string): Promise<EstimateRow> {
  const job = await db.selectFrom("estimates_jobs").selectAll().where("id", "=", jobId).executeTakeFirst();
  if (!job) throw gone("job");
  if (!job.comparison) throw new Refusal("not_closed", `Close ${job.number} first, so its actual times are settled.`);
  const from = job.estimate_id ? await getEstimate(db, job.estimate_id) : null;
  const l = learnedFrom(job.plan, job.comparison, Number(job.qty));
  const input: EstimateInput = {
    ...(from ? body(from) : { quantities: [Number(job.qty)] }),
    part_name: job.part_name, part_id: job.part_id, part_number: job.part_number, customer_part: job.customer_part, customer_id: job.customer_id, customer_name: job.customer_name,
    ...(job.plan.steps.length ? { operations: withoutRates(l.operations) } : {}),
    ...(job.plan.materials.length ? { materials: l.materials } : {}),
    ...(l.scrap_pct !== null ? { scrap_pct: l.scrap_pct } : {}),
  };
  return createEstimate(db, who, input, { kind: "job", id: job.id, label: job.number, learned: l.learned });
}

/** The last closed job of the same part, for "what did it really take last time". */
export async function lastJobOf(db: Db, e: Pick<EstimateRow, "part_id" | "part_name" | "part_number" | "customer_id" | "customer_name">) {
  const base = db.selectFrom("estimates_jobs").select(["id", "number", "qty", "closed_at", "comparison"]).where("status", "=", "closed").where("comparison", "is not", null).orderBy("closed_at", "desc");
  if (e.part_id) return base.where("part_id", "=", e.part_id).executeTakeFirst();
  // A part with no stock record is the same part when the same customer calls it the same thing.
  const q = e.part_number ? base.where(sql<boolean>`lower(part_number) = lower(${e.part_number})`) : base.where(sql<boolean>`lower(part_name) = lower(${e.part_name})`);
  return (e.customer_id ? q.where("customer_id", "=", e.customer_id) : q.where(sql<boolean>`lower(coalesce(customer_name, '')) = lower(${e.customer_name ?? ""})`)).executeTakeFirst();
}

export interface Quoted { estimate: EstimateRow; order_id: string; order_number: string | null; quote_number: string | null; warning: string | null }

/**
 * Give the customer a price: a draft order in Sales at one quantity, its quote
 * PDF listing the other quantities, and the estimate's prices and rates kept
 * as they were. Asked twice, the order is the same one (Sales knows it by the
 * estimate it came from).
 */
export async function quoteEstimate(db: Db, who: Who, id: string, input: { quantity: number; tax_rate: number; customer_id?: string; new_customer?: boolean }): Promise<Quoted> {
  return platform().exclusive.serial(`estimates:quote:${who.orgId}:${id}`, async () => {
    const row = await getEstimate(db, id);
    if (row.superseded_by) throw new Refusal("superseded", `${row.number} has a newer version. Quote that one.`);
    if (row.status !== "draft") throw new Refusal("already_quoted", `${row.number} was already ${row.status}.`);
    if (!row.customer_id && !row.customer_name) throw new Refusal("no_customer", "Say who this is for before quoting it.");
    if (!row.quantities.includes(input.quantity)) throw new Refusal("not_a_break", `Pick one of the quantities it is priced at: ${row.quantities.join(", ")}.`);
    if (row.valid_until && row.valid_until < (await platform().accounts.dayFor(who.userId))) throw new Refusal("expired", "The day this price is good until has passed. Choose a later one.");
    const { prices, missing } = await priced(db, row, who);
    if (missing.length) throw new Refusal("not_ready", missing.join(" "));
    const main = prices.find((p) => p.qty === input.quantity)!;
    const currency = { currency: row.currency };
    const order = await must(who, "sales:create-order", {
      status: "draft",
      // `typed`: the order comes from an estimate, but a person here wrote the name.
      customer: row.customer_id || input.customer_id
        ? { id: row.customer_id ?? input.customer_id }
        : { name: row.customer_name, ...(row.customer_email ? { email: row.customer_email } : {}), typed: true, ...(input.new_customer ? { new: true } : {}) },
      items: [
        // The customer's own parts are not ours to take out of stock: the line sells the work on them.
        { ...(row.part_id && !row.customer_part ? { part_id: row.part_id } : {}), description: [row.part_name, row.part_number].filter(Boolean).join(" · "), qty: main.qty, unit_price: main.unit_price, metadata: currency },
        ...row.charges.filter((c) => c.amount > 0).map((c) => ({ description: c.name, qty: 1, unit_price: c.amount, metadata: currency })),
      ],
      metadata: { estimate_id: row.id, estimate_number: row.number, currency: row.currency },
      source: { name: "Estimate", ref: row.id },
    });
    const orderId = String(order.orderId);
    const lineIds = Array.isArray(order.lineIds) ? (order.lineIds as string[]) : [];
    await platform().activity.transaction(who.orgId, db, async (trx, log) => {
      await trx.updateTable("estimates_estimates").set({
        status: "quoted", order_id: orderId, order_line_id: lineIds[0] ?? null, quoted_qty: main.qty, priced: jsonb(prices),
        operations: jsonb(row.operations.map((o, i) => ({ ...o, rates: main.operations[i]!.rates }))), customer_id: row.customer_id ?? (typeof order.customerId === "string" ? order.customerId : null), updated_at: new Date(),
      }).where("id", "=", row.id).execute();
      await log({ orgId: who.orgId, userId: who.userId, action: "estimate_quoted", ref: { module: "estimates", entityType: "estimate", entityId: row.id }, diff: { number: row.number, qty: main.qty, total: main.total, order: order.orderNumber ?? orderId } });
    });
    const shop = await platform().orgs.get(who.orgId);
    const others = prices.filter((p) => p.qty !== main.qty).map((p) => ({ qty: p.qty, unit_price: p.unit_price, total: p.total }));
    const doc = await ask(who, "sales:prepare-document", { kind: "quote", shop_name: shop?.name || "Quote", ...(row.valid_until ? { deadline: row.valid_until } : {}), tax_rate: input.tax_rate, price_breaks: others }, { kind: "sales:order", id: orderId });
    await withdrawOlderQuotes(db, who, row);
    // event-loss-ok: The quote or job is stored and floor work uses its explicit actions; this optional notice does not accept a quote or record output.
    await platform().events.emit("estimates.estimate.quoted", { orgId: who.orgId, estimateId: row.id, number: row.number, orderId, qty: main.qty, total: main.total, currency: row.currency });
    return {
      estimate: await getEstimate(db, id), order_id: orderId, order_number: typeof order.orderNumber === "string" ? order.orderNumber : null,
      quote_number: doc.ok && typeof doc.number === "string" ? doc.number : null,
      warning: doc.ok ? null : `The order is in Sales, but its quote PDF was not made: ${doc.error ?? "it did not answer"} Prepare it from the order.`,
    };
  });
}

/** An older version's draft order is an offer nobody stands behind any more. One already confirmed is left alone. */
async function withdrawOlderQuotes(db: Db, who: Who, row: EstimateRow): Promise<void> {
  const older = await db.selectFrom("estimates_estimates").select("order_id").where("family_id", "=", row.family_id).where("version", "<", row.version).where("order_id", "is not", null).execute();
  for (const o of older) {
    const order = await platform().entities.lookup(who.orgId, "sales:order", o.order_id!).catch(() => null);
    if (order?.fields?.status === "draft") await ask(who, "sales:cancel-order", {}, { kind: "sales:order", id: o.order_id! });
  }
}

/** The customer said yes: the order takes the quantity they chose and is confirmed. The job is made by the caller. */
export async function acceptEstimate(db: Db, who: Who, id: string, input: { quantity?: number; customer_po?: string; due_date?: string | null }): Promise<EstimateRow> {
  return platform().exclusive.serial(`estimates:quote:${who.orgId}:${id}`, async () => {
    const row = await getEstimate(db, id);
    if (row.status === "accepted") {
      const order = row.order_id ? await platform().entities.lookup(who.orgId, "sales:order", row.order_id) : null;
      if (["confirmed", "fulfilled", "shipped", "closed"].includes(String(order?.fields?.status))) return row;
      if (order?.fields?.status !== "draft" || !row.order_id) throw new Refusal("order_not_confirmed", "Sales has not confirmed this order. Confirm it there before making its job.");
      await must(who, "sales:confirm-order", { ...(row.customer_po ? { customer_po: row.customer_po } : {}) }, { kind: "sales:order", id: row.order_id });
      return row;
    }
    if (row.superseded_by) throw new Refusal("superseded", `${row.number} has a newer version. Accept that one.`);
    if (row.status !== "quoted" || !row.order_id || !row.priced) throw new Refusal("not_quoted", `Quote ${row.number} first, so there is a price to accept.`);
    const pending = (row.metadata as { acceptance_pending?: typeof input } | null)?.acceptance_pending;
    input = pending ?? input;
    const qty = input.quantity ?? Number(row.quoted_qty);
    const at = row.priced.find((p) => p.qty === qty);
    if (!at) throw new Refusal("not_a_break", `It was quoted at ${row.priced.map((p) => p.qty).join(", ")}. For another quantity, make a new version.`);
    const order = { kind: "sales:order", id: row.order_id };
    const mark = (set: Record<string, unknown>) => db.updateTable("estimates_estimates").set({ ...set, updated_at: new Date() } as never).where("id", "=", id).execute();
    await mark({ metadata: jsonb({ ...row.metadata, acceptance_pending: { ...input, quantity: qty } }), ...(input.customer_po ? { customer_po: input.customer_po } : {}) });
    const isConfirmed = async () => ["confirmed", "fulfilled", "shipped", "closed"].includes(String((await platform().entities.lookup(who.orgId, "sales:order", row.order_id!))?.fields?.status));
    const alreadyConfirmed = !!pending && await isConfirmed();
    if (qty !== Number(row.quoted_qty) && !alreadyConfirmed) {
      if (!row.order_line_id) throw new Refusal("no_line", "The order's line could not be found, so its quantity was not changed. Change it in Sales.");
      await must(who, "sales:change-line", { line: row.order_line_id, qty, unit_price: at.unit_price }, order);
    }
    const said: Awaited<ReturnType<typeof ask>> = alreadyConfirmed ? { ok: true } : await ask(who, "sales:confirm-order", { ...(input.customer_po ? { customer_po: input.customer_po } : {}), ...(input.due_date ? { due_date: input.due_date } : {}) }, order);
    if (!said.ok && !(await isConfirmed())) {
      throw new Refusal(said.code ?? "refused", said.error ?? "The order could not be confirmed.");
    }
    await accepted(db, who, row, qty, "quoted");
    return getEstimate(db, id);
  });
}

/** Record the yes with its line in History. `from` is the status it is expected in: anything else means it was recorded already. */
async function accepted(db: Db, who: Who, row: EstimateRow, qty: number, from: "quoted" | "accepted"): Promise<void> {
  const done = await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    const now = await trx.updateTable("estimates_estimates").set({ status: "accepted", accepted_qty: qty, metadata: jsonb({ ...row.metadata, acceptance_pending: null }), updated_at: new Date() }).where("id", "=", row.id).where("status", "=", from).returning("id").executeTakeFirst();
    if (now) await log({ orgId: who.orgId, userId: who.userId, action: "estimate_accepted", ref: { module: "estimates", entityType: "estimate", entityId: row.id }, diff: { number: row.number, qty } });
    if (now) await keepEvent(trx, `estimates:${row.id}`, "estimates.estimate.accepted", { orgId: who.orgId, estimateId: row.id, number: row.number, orderId: row.order_id, qty });
    return !!now;
  });
  if (!done) return;
  await deliverKeptEvents(who.orgId, db, [`estimates:${row.id}`]);
}

export async function declineEstimate(db: Db, who: Who, id: string): Promise<EstimateRow> {
  const row = await getEstimate(db, id);
  if (row.status === "declined") return row;
  if (row.status !== "quoted") throw new Refusal("not_quoted", `Only a quoted estimate can be declined; ${row.number} is ${row.status}.`);
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    await trx.updateTable("estimates_estimates").set({ status: "declined", updated_at: new Date() }).where("id", "=", id).where("status", "=", "quoted").execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "estimate_declined", ref: { module: "estimates", entityType: "estimate", entityId: id }, diff: { number: row.number } });
  });
  const order = row.order_id ? await platform().entities.lookup(who.orgId, "sales:order", row.order_id).catch(() => null) : null;
  if (order?.fields?.status === "draft") await ask(who, "sales:cancel-order", {}, { kind: "sales:order", id: row.order_id! });
  return getEstimate(db, id);
}

/** An order confirmed in Sales is its estimate accepted, at the quantity the order now says. */
export function registerOrderFollower(): void {
  platform().events.on("sales.order.status_changed", "estimates", async (payload) => {
    const p = payload as { orgId?: string; orderId?: string; from?: string; to?: string };
    if (!p.orgId || !p.orderId || p.from !== "draft" || p.to !== "confirmed") return;
    const db = (await platform().tenants.getDb(p.orgId)) as Db;
    const row = await db.selectFrom("estimates_estimates").selectAll().where("order_id", "=", p.orderId).where("status", "=", "quoted").executeTakeFirst();
    if (!row || (row.metadata as { acceptance_pending?: unknown } | null)?.acceptance_pending) return;
    const line = row.order_line_id ? await platform().entities.lookup(p.orgId, "sales:order_item", row.order_line_id).catch(() => null) : null;
    const qty = Number(line?.fields?.qty ?? row.quoted_qty);
    await accepted(db, { orgId: p.orgId, userId: null }, row, qty, "quoted");
  });
}
