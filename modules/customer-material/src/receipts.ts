import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// Taking a customer's parts in, and reading what is here.

import { keepInvoicedBasis } from "./pricing.js";
import { platform, textSearchWhere, type ActivityLogParams } from "@cobblr/platform-contract";
import { sql, type Selectable, type Transaction } from "kysely";
import { z } from "zod";
import type { CustomerMaterialDB, Db, LinesTable, ReceiptsTable } from "./db.js";
import { countsOf } from "./counts.js";
import { Refused } from "./refused.js";
import { finishDeletions, settleStock, stockLines } from "./stock.js";

const line = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().optional();
const MOST = 10_000_000;
const count = z.coerce.number().finite().min(0).max(MOST);

export const LineInput = z.object({
  part_number: line(200),
  description: z.string().trim().min(1, "Say what the parts are.").max(500),
  unit: z.string().trim().min(1).max(30).default("each"),
  qty_expected: count.nullable().optional(),
  qty_received: count.positive("Count at least one."),
  qty_damaged: count.default(0),
  damage_note: line(1000),
  location_id: line(100),
  service: line(500),
  unit_price: count.nullable().optional(),
  price_basis: z.enum(["piece", "lot"]).default("piece"),
}).refine((l) => l.qty_damaged <= l.qty_received, { message: "More are damaged than came in.", path: ["qty_damaged"] });

export const ReceiptInput = z.object({
  customer: z.object({ kind: line(100), id: line(100), name: z.string().trim().min(1, "Say whose parts these are.").max(200) }),
  customer_po: line(200),
  packing_slip: line(200),
  received_on: z.string().date().optional(),
  notes: line(10_000),
  metadata: z.record(z.unknown()).optional(),
  lines: z.array(LineInput).min(1, "Add at least one line of parts.").max(200),
});

export const ReceiptPatch = z.object({
  customer_po: line(200),
  packing_slip: line(200),
  received_on: z.string().date().optional(),
  condition: z.enum(["good", "damaged", "mixed"]).optional(),
  notes: line(10_000),
  metadata: z.record(z.unknown()).optional(),
});

/** What can be put right on a line after it came in. Not the count: a piece
 *  that is not there is recorded as missing, so the customer can be told. */
export const LinePatch = z.object({
  part_number: line(200),
  description: z.string().trim().min(1).max(500).optional(),
  damage_note: line(1000),
  service: line(500),
  unit_price: count.nullable().optional(),
  price_basis: z.enum(["piece", "lot"]).optional(),
  job_kind: line(100),
  job_id: line(100),
  job_label: line(200),
  operation: line(200),
});

type Log = (p: ActivityLogParams) => Promise<void>;
export type Trx = Transaction<CustomerMaterialDB>;
export const refOf = (receiptId: string) => ({ module: "customer-material", entityType: "receipt", entityId: receiptId });

/** Everything that changes a receipt goes through here, one at a time per
 *  receipt, first finishing any stock change an earlier call left open. */
export async function withReceipt<T>(db: Db, orgId: string, userId: string | null, receiptId: string, work: () => Promise<T>): Promise<T> {
  const result = await platform().exclusive.serial(`customer-material:${orgId}:${receiptId}`, async () => {
    await finishDeletions(db, orgId);
    const { finishImports } = await import("./cutover.js");
    await finishImports(db, orgId, userId, receiptId);
    await stockLines(db, orgId, userId, receiptId);
    await settleStock(db, orgId, userId, receiptId);
    const out = await work();
    await settleStock(db, orgId, userId, receiptId);
    return out;
  });
  await deliverKeptEvents(orgId, db, [`customer-material:${receiptId}`]);
  return result;
}

/** The next number in a run ("CR-0007"), under a lock two makers wait on. */
export async function nextNumber(trx: Trx, prefix: "CR-" | "PL-"): Promise<string> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`customer-material:${prefix}`}, 0))`.execute(trx);
  const row = prefix === "CR-"
    ? await trx.selectFrom("customer_material_receipts").select(sql<string | null>`max((substring(receipt_number from '^CR-([0-9]{1,15})$'))::bigint)::text`.as("top")).executeTakeFirst()
    : await trx.selectFrom("customer_material_returns").select(sql<string | null>`max((substring(return_number from '^PL-([0-9]{1,15})$'))::bigint)::text`.as("top")).executeTakeFirst();
  return `${prefix}${String((Number(row?.top) || 0) + 1).padStart(4, "0")}`;
}

/** `as` is the id to make it under: the same one twice answers the receipt
 *  already made. */
export async function receiveParts(db: Db, orgId: string, userId: string | null, input: z.output<typeof ReceiptInput>, as?: string, lineStamps?: readonly string[]): Promise<{ id: string; receipt_number: string }> {
  if (input.metadata && "cutover_lines" in input.metadata) throw new Refused("reserved_metadata", "Import history is maintained with its receipt.", 400);
  const day = input.received_on ?? (await platform().accounts.dayFor(userId));
  const damaged = input.lines.reduce((s, l) => s + l.qty_damaged, 0);
  const all = input.lines.reduce((s, l) => s + l.qty_received, 0);
  const made = await platform().activity.transaction(orgId, db, async (trx: Trx, log: Log) => {
    if (as) {
      const had = await trx.selectFrom("customer_material_receipts").select(["id", "receipt_number"]).where("id", "=", as).executeTakeFirst();
      if (had) return { ...had, already: true };
    }
    // check-then-insert: the same id is only ever given by one cutover at a time, which runs alone (core_import_cutover_runs_one_idx).
    const receipt = await trx.insertInto("customer_material_receipts").values({
      ...(as ? { id: as } : {}),
      receipt_number: await nextNumber(trx, "CR-"),
      customer_kind: input.customer.id ? (input.customer.kind ?? null) : null,
      customer_id: input.customer.id ?? null,
      customer_name: input.customer.name,
      customer_po: input.customer_po ?? null,
      packing_slip: input.packing_slip ?? null,
      received_on: day,
      condition: damaged === 0 ? "good" : damaged >= all ? "damaged" : "mixed",
      notes: input.notes ?? null,
      metadata: input.metadata ?? {},
      created_by: userId,
    }).returning(["id", "receipt_number"]).executeTakeFirstOrThrow();
    const madeLines = await trx.insertInto("customer_material_lines").values(input.lines.map((l, position) => ({
      receipt_id: receipt.id, position,
      part_number: l.part_number ?? null, description: l.description, unit: l.unit,
      qty_expected: l.qty_expected ?? null, qty_received: l.qty_received, qty_damaged: l.qty_damaged, damage_note: l.damage_note ?? null,
      location_id: l.location_id ?? null, stock_part_id: null,
      job_kind: null, job_id: null, job_label: null, operation: null,
      service: l.service ?? null, unit_price: l.unit_price ?? null, price_basis: l.price_basis,
    }))).returning(["id", "position"]).execute();
    if (lineStamps) await trx.updateTable("customer_material_receipts").set({ metadata: {
      ...(input.metadata ?? {}), cutover_lines: Object.fromEntries(madeLines.map((l) => [l.id, lineStamps[l.position]])),
    } }).where("id", "=", receipt.id).execute();
    await log({ orgId, userId, action: "receipt_created", ref: refOf(receipt.id), diff: { name: `${receipt.receipt_number} ${input.customer.name}`, customer_po: input.customer_po ?? null, pieces: all, damaged } });
    await keepEvent(trx, `customer-material:${receipt.id}`, "customer-material.receipt.created", { orgId, receiptId: receipt.id, customer: input.customer.name, pieces: all, damaged });
    return { ...receipt, already: false };
  });
  // The counts reach Inventory under the receipt's lock; one that did not is
  // finished by the next change to the receipt.
  await withReceipt(db, orgId, userId, made.id, async () => undefined);
  return made;
}

/** A receipt has parts here until every piece is returned, scrapped or missing. */
const HERE = sql<string>`coalesce(sum(l.qty_received - l.qty_returned - l.qty_scrapped - l.qty_short - l.qty_consumed), 0)`;

export interface ReceiptQuery { q?: string; here?: boolean; customer?: string; unreadable: ReadonlySet<string> | undefined; limit: number; offset: number }

export function receiptRows(db: Db, query: Omit<ReceiptQuery, "limit" | "offset">) {
  let q = db.selectFrom("customer_material_receipts as r").leftJoin("customer_material_lines as l", "l.receipt_id", "r.id")
    .select(["r.id", "r.receipt_number", "r.customer_kind", "r.customer_id", "r.customer_name", "r.customer_po", "r.packing_slip", "r.received_on", "r.condition", "r.notes", "r.created_at", "r.updated_at"])
    .select(sql<Record<string, unknown>>`r.metadata - 'cutover_lines'`.as("metadata"))
    .select([
      HERE.as("qty_here"),
      sql<string>`coalesce(sum(l.qty_received), 0)`.as("qty_received"),
      sql<string>`coalesce(sum(l.qty_processed), 0)`.as("qty_processed"),
      sql<string>`coalesce(sum(l.qty_consumed), 0)`.as("qty_consumed"),
      sql<string>`coalesce(sum(l.qty_scrapped + l.qty_short), 0)`.as("qty_lost"),
      sql<string>`count(l.id)`.as("line_count"),
      sql<string>`count(*) over()`.as("__list_total"),
    ])
    .groupBy("r.id");
  if (query.customer) q = q.where(sql<string>`lower(r.customer_name)`, "=", query.customer.toLowerCase());
  if (query.here === true) q = q.having(HERE, ">", "0");
  if (query.here === false) q = q.having(HERE, "=", "0");
  const term = query.q?.trim();
  if (term) {
    q = q.where((eb) => eb.or([
      textSearchWhere(eb, term, { text: ["r.receipt_number", "r.customer_name", "r.customer_po", "r.packing_slip", "r.notes"], unreadable: query.unreadable }),
      eb.exists(eb.selectFrom("customer_material_lines as s").select("s.id").whereRef("s.receipt_id", "=", "r.id")
        .where((in_line) => textSearchWhere(in_line, term, { text: ["s.part_number", "s.description"], unreadable: query.unreadable }))),
    ]));
  }
  return q.orderBy("r.received_on", "desc").orderBy("r.receipt_number", "desc").orderBy("r.id");
}

type Line = Selectable<LinesTable>;
export type Receipt = Selectable<ReceiptsTable>;

/** Where a line is: the operation its job says it is at now, else the one
 *  last recorded here. A job module names it in `current_operation`. */
export async function withJobs<T extends Pick<Line, "job_kind" | "job_id" | "job_label" | "operation">>(orgId: string, lines: T[]): Promise<Array<T & { job: { kind: string; id: string; title: string; href: string | null } | null; at_operation: string | null }>> {
  const refs = lines.filter((l) => l.job_kind && l.job_id).map((l) => ({ kind: l.job_kind!, id: l.job_id! }));
  const found = refs.length ? await platform().entities.lookupMany(orgId, refs).catch(() => []) : [];
  const by = new Map(found.map((e) => [`${e.kind}|${e.id}`, e]));
  return lines.map((l) => {
    const e = by.get(`${l.job_kind}|${l.job_id}`);
    const now = e?.fields?.current_operation;
    return {
      ...l,
      job: l.job_kind && l.job_id ? { kind: l.job_kind, id: l.job_id, title: e?.title ?? l.job_label ?? "Job", href: e?.detailUrl ?? null } : null,
      at_operation: typeof now === "string" && now ? now : l.operation,
    };
  });
}

function visibleMetadata(metadata: Record<string, unknown>) {
  const { cutover_lines: _history, ...visible } = metadata;
  return visible;
}

export async function readReceipt(db: Db, orgId: string, id: string) {
  const receipt = await db.selectFrom("customer_material_receipts").selectAll().where("id", "=", id).executeTakeFirst();
  if (!receipt) return null;
  const [lines, returns, invoices, moves] = await Promise.all([
    db.selectFrom("customer_material_lines").selectAll().where("receipt_id", "=", id).orderBy("position").execute(),
    db.selectFrom("customer_material_returns").select(["id", "return_number", "carrier", "tracking_number", "returned_on", "created_at"]).where("receipt_id", "=", id).orderBy("created_at").execute(),
    db.selectFrom("customer_material_invoices").select(["id", "sales_order_id", "lines", "created_at"]).where("receipt_id", "=", id).orderBy("created_at").execute(),
    db.selectFrom("customer_material_moves as m").innerJoin("customer_material_lines as l", "l.id", "m.line_id")
      .select(["m.id", "m.line_id", "m.kind", "m.qty", "m.reason", "m.operation", "m.return_id", "m.at", "m.stock_done"])
      .where("l.receipt_id", "=", id).where("m.undone_at", "is", null).orderBy("m.at", "desc").execute(),
  ]);
  return {
    ...receipt, metadata: visibleMetadata(receipt.metadata),
    lines: (await withJobs(orgId, lines)).map((l) => ({ ...l, counts: countsOf(l) })),
    returns, invoices, moves,
  };
}

/** What of each customer's is here, line by line, and at which operation. */
export async function onTheFloor(db: Db, orgId: string, customer?: string) {
  let q = db.selectFrom("customer_material_lines as l").innerJoin("customer_material_receipts as r", "r.id", "l.receipt_id")
    .selectAll("l").select(["r.receipt_number", "r.customer_name", "r.customer_kind", "r.customer_id", "r.customer_po", "r.received_on"])
    .where(sql<boolean>`l.qty_received > l.qty_returned + l.qty_scrapped + l.qty_short + l.qty_consumed`);
  if (customer) q = q.where(sql<string>`lower(r.customer_name)`, "=", customer.trim().toLowerCase());
  const rows = await withJobs(orgId, await q.orderBy("r.customer_name").orderBy("r.received_on").orderBy("l.position").execute());
  const places = new Map((await platform().entities.lookupMany(orgId, [...new Set(rows.map((r) => r.location_id).filter((x): x is string => !!x))].map((id) => ({ kind: "core-locations:location", id }))).catch(() => [])).map((e) => [e.id, e.title]));
  const customers = new Map<string, { customer: string; pieces: number; lines: unknown[] }>();
  for (const r of rows) {
    const c = countsOf(r);
    const entry = customers.get(r.customer_name.toLowerCase()) ?? { customer: r.customer_name, pieces: 0, lines: [] };
    entry.pieces += c.here;
    entry.lines.push({
      line_id: r.id, receipt_id: r.receipt_id, receipt_number: r.receipt_number, customer_po: r.customer_po, received_on: r.received_on,
      part_number: r.part_number, description: r.description, unit: r.unit, here: c.here, to_do: c.to_do, ready: c.ready, consumed: c.consumed,
      operation: r.at_operation, job: r.job, place: r.location_id ? (places.get(r.location_id) ?? null) : null,
    });
    customers.set(r.customer_name.toLowerCase(), entry);
  }
  return [...customers.values()];
}

export async function changeReceipt(db: Db, orgId: string, userId: string | null, id: string, patch: z.output<typeof ReceiptPatch>) {
  return withReceipt(db, orgId, userId, id, () => platform().activity.transaction(orgId, db, async (trx: Trx, log: Log) => {
    const before = await trx.selectFrom("customer_material_receipts").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!before) throw new Refused("not_found", "That receipt is not here any more.", 404);
    const { metadata, ...rest } = patch;
    if (metadata && "cutover_lines" in metadata && JSON.stringify(metadata.cutover_lines) !== JSON.stringify(before.metadata.cutover_lines)) throw new Refused("reserved_metadata", "Import history is maintained with its receipt.", 400);
    const row = await trx.updateTable("customer_material_receipts")
      .set({ ...rest, ...(metadata ? { metadata: { ...before.metadata, ...metadata } } : {}), updated_at: new Date() })
      .where("id", "=", id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId, userId, action: "receipt_updated", ref: refOf(id), diff: patch as Record<string, unknown>, before: before as unknown as Record<string, unknown> });
    return { ...row, metadata: visibleMetadata(row.metadata) };
  }));
}

export async function changeLine(db: Db, orgId: string, userId: string | null, lineId: string, patch: z.output<typeof LinePatch>) {
  const target = await db.selectFrom("customer_material_lines").select("receipt_id").where("id", "=", lineId).executeTakeFirst();
  if (!target) throw new Refused("not_found", "That line is not on a receipt any more.", 404);
  return withReceipt(db, orgId, userId, target.receipt_id, () => platform().activity.transaction(orgId, db, async (trx: Trx, log: Log) => {
    const before = await trx.selectFrom("customer_material_lines").selectAll().where("id", "=", lineId).forUpdate().executeTakeFirst();
    if (!before) throw new Refused("not_found", "That line is not on a receipt any more.", 404);
    keepInvoicedBasis(before, patch.price_basis);
    const row = await trx.updateTable("customer_material_lines").set({ ...patch, updated_at: new Date() }).where("id", "=", lineId).returningAll().executeTakeFirstOrThrow();
    await log({ orgId, userId, action: "receipt_line_updated", ref: refOf(before.receipt_id), diff: { line: before.part_number ?? before.description, ...patch }, before: before as unknown as Record<string, unknown> });
    return row;
  }));
}

/** A receipt made by mistake goes; one anything has happened to stays, since
 *  it is the account of somebody else's property. */
export async function deleteReceipt(db: Db, orgId: string, userId: string | null, id: string): Promise<void> {
  await withReceipt(db, orgId, userId, id, async () => {
    const parts = await db.selectFrom("customer_material_lines").select(["stock_part_id"]).where("receipt_id", "=", id).execute();
    await platform().activity.transaction(orgId, db, async (trx: Trx, log: Log) => {
      const row = await trx.selectFrom("customer_material_receipts").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
      if (!row) return;
      const moved = await trx.selectFrom("customer_material_moves as m").innerJoin("customer_material_lines as l", "l.id", "m.line_id").select("m.id")
        .where("l.receipt_id", "=", id).where("m.undone_at", "is", null).limit(1).executeTakeFirst();
      if (moved) throw new Refused("already_worked", `Work is recorded on ${row.receipt_number}, so it stays as the account of ${row.customer_name}'s parts. Undo that work first if the receipt was a mistake.`);
      for (const p of parts) if (p.stock_part_id) await trx.insertInto("customer_material_stock_deletions")
        .values({ stock_part_id: p.stock_part_id, receipt_id: id }).onConflict((o) => o.doNothing()).execute();
      await trx.deleteFrom("customer_material_receipts").where("id", "=", id).execute();
      await log({ orgId, userId, action: "receipt_deleted", ref: refOf(id), diff: { name: `${row.receipt_number} ${row.customer_name}` } });
    });
    await finishDeletions(db, orgId);
  });
}
