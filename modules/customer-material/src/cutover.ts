// Customers' parts already in the shop on cutover day, each old receiver one
// receipt here. A newer file changes that receipt where it stands: only what
// the file itself brought differently, so the job, the operation, the price a
// person set, the number and the stock record with its label all stay.

import { keepInvoicedBasis } from "./pricing.js";
import { platform } from "@cobblr/platform-contract";
import { cutoverChanges, fileLineStamp, pairFileLines, registerCutoverLoader, type CutoverRecord, type CutoverValues } from "@cobblr/platform-contract/cutover";
import { stockWrite } from "@cobblr/platform-contract/stock-write";
import { countsOf, q4 } from "./counts.js";
import type { Db } from "./db.js";
import { LineInput, ReceiptInput, receiveParts, refOf, withReceipt, type Trx } from "./receipts.js";
import { Refused } from "./refused.js";
import { finishDeletions, stockLines } from "./stock.js";

const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Db;

/** The receipt's metadata key holding, by line id, the file line it came from. */
const LINES = "cutover_lines";

const inputOf = (l: CutoverValues, location: string | null) => ({
  part_number: l.part_number ?? null, description: l.description, qty_received: l.qty, service: l.service ?? null, unit_price: l.unit_price ?? null,
  location_id: location, ...(l.price_basis ? { price_basis: l.price_basis } : {}),
});

async function keepStamps(db: Db | Trx, receiptId: string, stamps: Record<string, string>) {
  await db.updateTable("customer_material_receipts").set({ metadata: platform().db.mergeJsonb("metadata", { [LINES]: stamps }) as never }).where("id", "=", receiptId).execute();
}

async function stampNew(db: Db, receiptId: string, record: CutoverRecord) {
  const made = await db.selectFrom("customer_material_lines").select(["id", "position"]).where("receipt_id", "=", receiptId).execute();
  await keepStamps(db, receiptId, Object.fromEntries(made.flatMap((l) => ((record.lines_before ?? record.lines)[l.position] ? [[l.id, fileLineStamp((record.lines_before ?? record.lines)[l.position]!)]] : []))));
}

export async function finishImports(db: Db, orgId: string, userId: string | null, receiptId: string) {
  const pending = await db.selectFrom("customer_material_import_operations").selectAll().where("receipt_id", "=", receiptId).execute();
  for (const op of pending) {
    const before = await db.selectFrom("customer_material_lines").selectAll().where("id", "=", op.line_id).executeTakeFirstOrThrow();
    keepInvoicedBasis(before, op.patch.price_basis);
    if (op.stock_part_id && Number(op.delta)) {
      const result = await stockWrite({
        orgId, userId, entity: { kind: "inventory:part", id: op.stock_part_id },
        event: { name: "customer-material.import" }, key: { operationId: op.id },
        args: { partId: op.stock_part_id, delta: Number(op.delta), reason: "customer material import", sourceKind: "customer-material:import", sourceId: op.id, exact: true },
      }) as { ok?: boolean; error?: string } | null;
      if (!result?.ok) throw new Refused("stock", result?.error ?? "Inventory did not take the new count.");
    }
    await db.transaction().execute(async (trx) => {
      const receipt = await trx.selectFrom("customer_material_receipts").select("metadata").where("id", "=", receiptId).forUpdate().executeTakeFirstOrThrow();
      const line = await trx.selectFrom("customer_material_lines").selectAll().where("id", "=", op.line_id).forUpdate().executeTakeFirstOrThrow();
      keepInvoicedBasis(line, op.patch.price_basis);
      await trx.updateTable("customer_material_lines").set({ ...op.patch, updated_at: new Date() } as never).where("id", "=", op.line_id).execute();
      await keepStamps(trx, receiptId, { ...(receipt.metadata[LINES] as Record<string, string>), [op.line_id]: op.stamp });
      await trx.deleteFrom("customer_material_import_operations").where("id", "=", op.id).execute();
    });
  }
}

async function change(orgId: string, userId: string | null, db: Db, r: CutoverRecord, customer: { id?: string; kind?: string; name: unknown }) {
  await withReceipt(db, orgId, userId, r.record_id, async () => {
    const receipt = await db.selectFrom("customer_material_receipts").selectAll().where("id", "=", r.record_id).executeTakeFirstOrThrow();
    const stamps = { ...((receipt.metadata as Record<string, unknown>)[LINES] as Record<string, string> | undefined) };
    const rows = await db.selectFrom("customer_material_lines").selectAll().where("receipt_id", "=", r.record_id).orderBy("position").execute();
    const byId = new Map(rows.map((x) => [x.id, x]));
    const plan = pairFileLines(rows.flatMap((x) => (stamps[x.id] ? [{ id: x.id, stamp: stamps[x.id]! }] : [])), r.lines, r.lines_before);
    const parse = (l: CutoverValues, i: number) => {
      const read = LineInput.safeParse(inputOf(l, r.line_refs[i]?.location ?? null));
      if (!read.success) throw new Refused("invalid", read.error.issues.map((x) => x.message).join(" "), 400);
      return read.data;
    };
    const header = cutoverChanges(r.values, r.before);
    if ("customer" in header && (String(customer.name).toLowerCase() !== receipt.customer_name.toLowerCase() || (customer.id ?? null) !== receipt.customer_id || (customer.id ? (customer.kind ?? null) : null) !== receipt.customer_kind) && rows.some((x) => x.stock_part_id)) {
      throw new Refused("customer_changed", `The file now gives ${receipt.receipt_number} to another customer, and Inventory holds its parts as ${receipt.customer_name}'s. Delete the receipt here and load again.`);
    }
    const worked = (id: string) => { const c = countsOf(byId.get(id)!); return c.processed + c.scrapped + c.short + c.consumed + c.returned > 0; };
    const touchesWork = plan.remove.some(worked) || plan.keep.some((k) => worked(k.id) && String(k.was.qty) !== String(r.lines[k.at]!.qty));
    if (touchesWork) throw new Refused("already_worked", `Work is recorded on ${receipt.receipt_number}, so its counts stay as they are here.`);

    const writer = await platform().entities.getWriter(orgId, "inventory:part");
    for (const { id, was, at } of plan.keep) {
      const next = r.lines[at]!;
      if (fileLineStamp(was) === fileLineStamp(next)) continue;
      const line = byId.get(id)!;
      const read = parse(next, at);
      const differs = (k: string) => String(was[k] ?? "") !== String(next[k] ?? "");
      if (differs("price_basis") && next.price_basis) keepInvoicedBasis(line, read.price_basis);
      const patch: Record<string, unknown> = {
        ...(differs("part_number") ? { part_number: read.part_number ?? null } : {}),
        ...(differs("description") ? { description: read.description } : {}),
        ...(differs("service") ? { service: read.service ?? null } : {}),
        ...(differs("price_basis") && next.price_basis ? { price_basis: read.price_basis } : {}),
        ...(differs("unit_price") ? { unit_price: read.unit_price ?? null } : {}),
        ...(differs("location") ? { location_id: read.location_id ?? null } : {}),
      };
      // The count moves by what the file moved it, so damage and the rest recorded here stand.
      const delta = q4(Number(next.qty) - Number(was.qty));
      if (delta) {
        patch.qty_received = q4(Number(line.qty_received) + delta);
        if (Number(patch.qty_received) < Number(line.qty_damaged)) throw new Refused("damaged", "The new count must include the pieces recorded as damaged.");
      }
      if (line.stock_part_id && ("part_number" in patch || "description" in patch || "location_id" in patch)) {
        const part = String((patch.part_number === undefined ? line.part_number : patch.part_number) ?? "");
        const description = String(patch.description ?? line.description);
        await writer?.update?.(orgId, line.stock_part_id, {
          ...("part_number" in patch || "description" in patch ? { name: part ? `${part} ${description}` : description } : {}),
          ...("location_id" in patch ? { location_id: patch.location_id } : {}),
        });
      }
      stamps[id] = fileLineStamp(next);
      await db.insertInto("customer_material_import_operations").values({
        receipt_id: r.record_id, line_id: id, stock_part_id: line.stock_part_id,
        delta, patch: JSON.stringify(patch), stamp: stamps[id]!,
      }).execute();
      await finishImports(db, orgId, userId, r.record_id);
    }

    for (const id of plan.remove) {
      const line = byId.get(id)!;
      delete stamps[id];
      await db.transaction().execute(async (trx) => {
        if (line.stock_part_id) await trx.insertInto("customer_material_stock_deletions").values({ stock_part_id: line.stock_part_id, receipt_id: r.record_id }).onConflict((o) => o.doNothing()).execute();
        await trx.deleteFrom("customer_material_lines").where("id", "=", id).execute();
        await keepStamps(trx, r.record_id, stamps);
      });
      await finishDeletions(db, orgId);
    }
    let position = Math.max(-1, ...rows.map((x) => x.position));
    for (const at of plan.add) {
      const l = parse(r.lines[at]!, at);
      await db.transaction().execute(async (trx) => {
        const made = await trx.insertInto("customer_material_lines").values({
          receipt_id: r.record_id, position: ++position,
          part_number: l.part_number ?? null, description: l.description, unit: l.unit,
          qty_expected: null, qty_received: l.qty_received, qty_damaged: 0, damage_note: null,
          location_id: l.location_id ?? null, stock_part_id: null,
          job_kind: null, job_id: null, job_label: null, operation: null,
          service: l.service ?? null, unit_price: l.unit_price ?? null, price_basis: l.price_basis,
        }).returning("id").executeTakeFirstOrThrow();
        stamps[made.id] = fileLineStamp(r.lines[at]!);
        await keepStamps(trx, r.record_id, stamps);
      });
    }
    await keepStamps(db, r.record_id, stamps);
    await stockLines(db, orgId, userId, r.record_id);

    const patch: Record<string, unknown> = {
      ...("customer_po" in header ? { customer_po: r.values.customer_po ?? null } : {}),
      ...("received_on" in header && r.values.received_on ? { received_on: r.values.received_on } : {}),
      ...("customer" in header ? { customer_name: customer.name, customer_id: customer.id ?? null, customer_kind: customer.id ? (customer.kind ?? null) : null } : {}),
    };
    await platform().activity.transaction(orgId, db, async (trx: Trx, log) => {
      if (Object.keys(patch).length) await trx.updateTable("customer_material_receipts").set({ ...patch, updated_at: new Date() } as never).where("id", "=", r.record_id).execute();
      await log({ orgId, userId, action: "receipt_updated", ref: refOf(r.record_id), diff: { ...patch, lines_changed: plan.keep.filter((k) => fileLineStamp(k.was) !== fileLineStamp(r.lines[k.at]!)).length, lines_added: plan.add.length, lines_removed: plan.remove.length } });
    });
  });
}

export function registerCustomerMaterialCutover(): void {
  registerCutoverLoader("customer-parts", {
    kind: "customer-material:receipt",
    async load({ orgId, userId, source }, r) {
      const db = await dbOf(orgId);
      const found = r.refs.customer ? await platform().entities.lookup(orgId, "sales:customer", r.refs.customer) : null;
      const customer = found ? { kind: "sales:customer", id: found.id, name: found.title } : { name: r.values.customer };
      const had = await db.selectFrom("customer_material_receipts").select("metadata").where("id", "=", r.record_id).executeTakeFirst();
      if (had) {
        // A first load cut off before its lines were stamped is stamped now.
        if (!(had.metadata as Record<string, unknown>)[LINES]) await stampNew(db, r.record_id, r);
        await change(orgId, userId, db, r, customer);
        return { record_id: r.record_id };
      }
      const read = ReceiptInput.safeParse({
        customer,
        customer_po: r.values.customer_po ?? null,
        ...(r.values.received_on ? { received_on: r.values.received_on } : {}),
        notes: `Receiver ${r.external_id} in ${source}`,
        lines: r.lines.map((l, i) => inputOf(l, r.line_refs[i]?.location ?? null)),
      });
      if (!read.success) throw new Refused("invalid", read.error.issues.map((i) => i.message).join(" "), 400);
      const made = await receiveParts(db, orgId, userId, read.data, r.record_id, r.lines.map(fileLineStamp));
      return { record_id: made.id };
    },
    async present(orgId, ids) {
      const rows = ids.length ? await (await dbOf(orgId)).selectFrom("customer_material_receipts").select("id").where("id", "in", [...ids]).execute() : [];
      return new Set(rows.map((x) => x.id));
    },
    async totals(orgId, ids) {
      const rows = ids.length ? await (await dbOf(orgId)).selectFrom("customer_material_lines").select(["qty_received", "qty_returned", "qty_scrapped", "qty_short", "qty_consumed"]).where("receipt_id", "in", [...ids]).execute() : [];
      return { qty: rows.reduce((s, l) => s + Number(l.qty_received) - Number(l.qty_returned) - Number(l.qty_scrapped) - Number(l.qty_short) - Number(l.qty_consumed), 0) };
    },
  });
}
