// Customers and open orders brought over from another system.

import { platform } from "@cobblr/platform-contract";
import { ActionRefusal } from "@cobblr/platform-contract/action-refusal";
import { cutoverChanges, fileLineStamp, pairFileLines, registerCutoverLoader, type CutoverRecord, type CutoverValues } from "@cobblr/platform-contract/cutover";
import { sql, type Kysely } from "kysely";
import { createOrder } from "./create-order.js";
import type { SalesDB } from "./db.js";
import { addLine, changeLine, removeLine } from "./order-lines.js";
import { withOrderLock } from "./order-lock.js";

const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<SalesDB>;

/** Where an order line keeps the file line it came from; one without it was added here. */
const LINE = "cutover_line";

function linesOf(r: CutoverRecord) {
  return r.lines.map((l, i) => {
    const part = r.line_refs[i]?.part_number ?? null;
    // A number nobody has a part for is kept in the words of the line.
    const description = [part ? null : l.part_number, l.description].filter(Boolean).join(" ") || String(l.part_number ?? r.external_id);
    return { part_id: part, description, qty: Number(l.qty), unit_price: l.unit_price === null || l.unit_price === undefined ? null : Number(l.unit_price), metadata: { [LINE]: fileLineStamp(l) } };
  });
}

const text = (v: CutoverValues[string]) => (v === null || v === undefined || v === "" ? null : String(v));
/** The customer columns among these values; a name is never blanked. */
function customerColumns(v: CutoverValues): { name?: string; email?: string | null; phone?: string | null; address?: string | null; notes?: string | null } {
  return {
    ...(text(v.name ?? null) ? { name: text(v.name!)! } : {}),
    ...Object.fromEntries((["email", "phone", "address", "notes"] as const).filter((k) => k in v).map((k) => [k, text(v[k]!)])),
  };
}

export function registerSalesCutover(): void {
  registerCutoverLoader("customers", {
    kind: "sales:customer",
    async load({ orgId, userId }, r) {
      const db = await dbOf(orgId);
      const columns = customerColumns(r.values);
      const made = await platform().activity.transaction(orgId, db, async (trx, log) => {
        const had = await trx.selectFrom("sales_customers").selectAll().where("id", "=", r.record_id).forUpdate().executeTakeFirst();
        if (!had) {
          await trx.insertInto("sales_customers").values({ id: r.record_id, name: columns.name ?? r.external_id, email: columns.email ?? null, phone: columns.phone ?? null, address: columns.address ?? null, notes: columns.notes ?? null, instance: "sales", metadata: {} }).execute();
          await log({ orgId, userId, action: "customer_created", ref: { module: "sales", entityType: "customer", entityId: r.record_id }, diff: { name: columns.name } });
          return true;
        }
        const changed = customerColumns(cutoverChanges(r.values, r.before));
        if (Object.keys(changed).length) {
          await trx.updateTable("sales_customers").set({ ...changed, updated_at: new Date() }).where("id", "=", r.record_id).execute();
          if (changed.name) await trx.updateTable("sales_orders").set({ customer_name: changed.name }).where("customer_id", "=", r.record_id).execute();
          await log({ orgId, userId, action: "customer_updated", ref: { module: "sales", entityType: "customer", entityId: r.record_id }, diff: changed, before: had as unknown as Record<string, unknown> });
        }
        return false;
      });
      // event-loss-ok: Order state, stock and money have their own saved receipts; this optional record notice is not fulfilment, shipping or payment itself.
      if (made) await platform().events.emit("sales.customer.created", { orgId, customerId: r.record_id, userId });
      return { record_id: r.record_id };
    },
    async present(orgId, ids) {
      const rows = ids.length ? await (await dbOf(orgId)).selectFrom("sales_customers").select("id").where("id", "in", [...ids]).execute() : [];
      return new Set(rows.map((x) => x.id));
    },
    totals: async () => ({}),
  });

  registerCutoverLoader("open-orders", {
    kind: "sales:order",
    async load({ orgId, userId, source }, r) {
      const db = await dbOf(orgId);
      const v = r.values;
      const lines = linesOf(r);
      const notes = v.customer_po ? `Customer PO ${v.customer_po}` : null;
      const had = await db.selectFrom("sales_orders").select(["id", "status"]).where("id", "=", r.record_id).executeTakeFirst();
      if (!had) {
        const made = await createOrder(db, orgId, userId, {
          order_number: String(v.order_number), source: { name: `cutover:${source}`, ref: r.external_id },
          ...(r.refs.customer ? { customer: { id: r.refs.customer } } : {}),
          ...(v.order_date ? { order_date: v.order_date } : {}), ...(v.due_date ? { due_date: v.due_date } : {}), ...(notes ? { notes, metadata: { customer_po: String(v.customer_po) } } : {}),
          items: lines,
        });
        if (!made.ok) throw new ActionRefusal(made.error);
        return { record_id: made.orderId };
      }
      if (had.status !== "draft" && had.status !== "confirmed") throw new ActionRefusal(`Order ${v.order_number} is ${had.status} here, so the file no longer changes it.`);
      const changed = cutoverChanges(v, r.before);
      const header: Record<string, unknown> = {};
      if ("order_date" in changed && v.order_date) header.order_date = v.order_date;
      if ("due_date" in changed) header.due_date = v.due_date;
      if ("customer_po" in changed) header.notes = notes;
      if ("customer" in changed && r.refs.customer) {
        // The file's customer may have been merged into another one since: the order goes to the one that was kept.
        const now = await platform().entities.lookup(orgId, "sales:customer", r.refs.customer);
        header.customer_id = now?.id ?? r.refs.customer;
        header.customer_name = now?.title ?? null;
      }
      if (Object.keys(header).length) {
        await withOrderLock(db, orgId, userId, r.record_id, () => platform().activity.transaction(orgId, db, async (trx, log) => {
          await trx.updateTable("sales_orders").set({ ...header, ...("customer_po" in changed ? { metadata: sql`metadata || ${JSON.stringify({ customer_po: v.customer_po ? String(v.customer_po) : "" })}::jsonb` } : {}), updated_at: new Date() } as never).where("id", "=", r.record_id).execute();
          await log({ orgId, userId, action: "order_updated", ref: { module: "sales", entityType: "order", entityId: r.record_id }, diff: header });
        }));
      }
      if (JSON.stringify(r.lines) !== JSON.stringify(r.lines_before)) {
        const rows = (await db.selectFrom("sales_order_items").select(["id", "metadata"]).where("order_id", "=", r.record_id).orderBy("created_at").orderBy("id").execute())
          .flatMap((x) => { const stamp = (x.metadata as Record<string, unknown> | null)?.[LINE]; return typeof stamp === "string" ? [{ id: x.id, stamp }] : []; });
        const plan = pairFileLines(rows, r.lines, r.lines_before);
        for (const { id, was, at } of plan.keep) {
          const next = r.lines[at]!;
          if (fileLineStamp(was) === fileLineStamp(next)) continue;
          const l = lines[at]!;
          const differs = (k: string) => String(was[k] ?? "") !== String(next[k] ?? "");
          await changeLine(db, orgId, userId, r.record_id, id, {
            ...(differs("part_number") || differs("description") ? { part_id: l.part_id, description: l.description } : {}),
            ...(differs("qty") ? { qty: l.qty } : {}),
            ...(differs("unit_price") ? { unit_price: l.unit_price } : {}),
            metadata: l.metadata,
          });
        }
        for (const at of plan.add) await addLine(db, orgId, userId, r.record_id, lines[at]!);
        for (const id of plan.remove) await removeLine(db, orgId, userId, id, r.record_id);
      }
      return { record_id: r.record_id };
    },
    async present(orgId, ids) {
      const rows = ids.length ? await (await dbOf(orgId)).selectFrom("sales_orders").select("id").where("id", "in", [...ids]).execute() : [];
      return new Set(rows.map((x) => x.id));
    },
    async totals(orgId, ids) {
      const rows = ids.length ? await (await dbOf(orgId)).selectFrom("sales_order_items").select(["qty", "unit_price"]).where("order_id", "in", [...ids]).execute() : [];
      return { qty: rows.reduce((s, l) => s + Number(l.qty), 0), amount: rows.reduce((s, l) => s + Number(l.qty) * Number(l.unit_price ?? 0), 0) };
    },
  });
}
