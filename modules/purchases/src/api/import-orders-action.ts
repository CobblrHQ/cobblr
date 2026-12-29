// Import orders (purchases:import-orders): file a batch of past orders at once.
//
// One action, so one confirmation: the assistant asks the person once for the
// whole batch (the action is not undoable), and the page shows a preview
// (dry_run) before it files. Every order is keyed by (vendor, order number), so
// bringing the same file in again finds each order already kept and changes
// nothing. An order that arrived long ago is a record only (historical.ts).
import { createHash } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { arrivedEverywhere, platform } from "@cobblr/platform-contract";
import type { PurchasesDB } from "../db.js";
import { addsStockOnFiling, stockSinceDefault } from "../historical.js";
import { ordersFromCsv, ordersFromJson, type ImportOrder } from "../import-orders.js";
import { receiveIfArrived } from "../receive.js";
import { vendorFound, vendorNamed } from "../vendor-name.js";

const INSTANCE = "purchases";
const MAX_ORDERS = 300;
const MAX_LINES = 3000;

const keyOf = (o: ImportOrder): string =>
  createHash("sha256").update(JSON.stringify([o.vendor.trim().toLowerCase(), o.order_number ? o.order_number.trim().toLowerCase() : null, o.order_number ? null : o.ordered_at])).digest("hex");

interface Planned {
  vendor: string;
  order_number: string | null;
  ordered_at: string | null;
  status: string;
  lines: number;
  total: number | null;
  outcome: "new" | "already";
  adds_stock: boolean;
  new_vendor: boolean;
  order_id?: string;
}

export function registerImportOrdersAction(): void {
  platform().actions.registerHandler("purchases.import-orders", async (ctx) => {
    const args = (ctx.args ?? {}) as Record<string, unknown>;
    let read;
    if (typeof args.csv === "string" && args.csv.trim()) read = ordersFromCsv(args.csv);
    else if (typeof args.orders === "string" && args.orders.trim()) {
      try {
        read = ordersFromJson(JSON.parse(args.orders));
      } catch {
        return { ok: false, error: "the orders are not valid JSON" };
      }
    } else if (args.orders !== undefined && args.orders !== null) read = ordersFromJson(args.orders);
    else return { ok: false, error: "give the orders to import: orders (JSON) or csv" };
    if (read.problems.length > 0) return { ok: false, error: `nothing was imported; ${read.problems.length === 1 ? "one thing needs fixing" : `${read.problems.length} things need fixing`}: ${read.problems.slice(0, 8).join("; ")}`, problems: read.problems };
    const orders = read.orders;
    const lineCount = orders.reduce((n, o) => n + o.lines.length, 0);
    if (orders.length > MAX_ORDERS || lineCount > MAX_LINES) return { ok: false, error: `a batch is at most ${MAX_ORDERS} orders and ${MAX_LINES} lines; split the file` };

    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<PurchasesDB>;
    const today = arrivedEverywhere(new Date());
    const stockSince = typeof args.stock_since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.stock_since) ? args.stock_since : stockSinceDefault(today);
    const override = typeof args.add_to_stock === "boolean" ? args.add_to_stock : null;
    const dry = args.dry_run === true;

    const plan: Planned[] = [];
    const seen = new Set<string>();
    for (const o of orders) {
      const key = keyOf(o);
      const dup = seen.has(key);
      seen.add(key);
      const existing = await db.selectFrom("purchases_orders").select("id").where(sql<boolean>`metadata ->> 'import_key' = ${key}`).executeTakeFirst()
        ?? (o.order_number
          ? await db
              .selectFrom("purchases_orders")
              .select("id")
              .where("instance", "=", INSTANCE)
              .where(sql<boolean>`lower(trim(vendor)) = ${o.vendor.trim().toLowerCase()}`)
              .where(sql<boolean>`lower(trim(order_number)) = ${o.order_number.trim().toLowerCase()}`)
              .executeTakeFirst()
          : undefined);
      plan.push({
        vendor: o.vendor,
        order_number: o.order_number,
        ordered_at: o.ordered_at,
        status: o.status,
        lines: o.lines.length,
        total: o.total_cost,
        outcome: existing || dup ? "already" : "new",
        adds_stock: addsStockOnFiling(o, { addToStock: override, stockSince }),
        new_vendor: !(await vendorNamed(db, INSTANCE, o.vendor)) && !plan.some((p) => p.outcome === "new" && p.vendor.trim().toLowerCase() === o.vendor.trim().toLowerCase()),
        ...(existing ? { order_id: existing.id } : {}),
      });
    }
    const fresh = plan.filter((p) => p.outcome === "new");
    const counts = {
      orders: orders.length,
      new: fresh.length,
      already_kept: plan.length - fresh.length,
      lines: fresh.reduce((n, p) => n + p.lines, 0),
      adding_stock: fresh.filter((p) => p.adds_stock).length,
      record_only: fresh.filter((p) => !p.adds_stock).length,
      new_vendors: fresh.filter((p) => p.new_vendor).map((p) => p.vendor),
    };
    const said = `${counts.new} new order${counts.new === 1 ? "" : "s"} (${counts.lines} lines), ${counts.already_kept} already kept; ${counts.record_only} record only, ${counts.adding_stock} adding stock${counts.new_vendors.length ? `; new vendor${counts.new_vendors.length === 1 ? "" : "s"}: ${[...new Set(counts.new_vendors)].join(", ")}` : ""}.`;
    if (dry) return { ok: true, dry_run: true, summary: `Would import ${said}`, counts, plan, stock_since: stockSince };
    if (fresh.length === 0) return { ok: true, summary: `Nothing new to import: ${said}`, counts, plan, stock_since: stockSince, changed: false };

    const currency = await platform().money.currency(ctx.orgId);
    const made: Array<{ id: string; add: boolean; arrived: boolean }> = [];
    await platform().activity.transaction(ctx.orgId, db, async (trx, log) => {
      for (let i = 0; i < orders.length; i++) {
        const o = orders[i]!;
        const p = plan[i]!;
        if (p.outcome !== "new") continue;
        const v = await vendorFound(trx, INSTANCE, o.vendor);
        const inserted = await trx
          .insertInto("purchases_orders")
          .values({
            vendor: v?.name ?? o.vendor,
            vendor_id: v?.id ?? null,
            order_number: o.order_number,
            url: o.url,
            ordered_at: o.ordered_at,
            arrived_at: o.arrived_at ?? (o.status === "arrived" ? o.ordered_at : null),
            status: o.status,
            total_cost: o.total_cost,
            shipping_cost: o.shipping_cost,
            notes: o.notes,
            tracking_number: null,
            tracking_added_by_user_id: null,
            add_to_stock: p.adds_stock,
            instance: INSTANCE,
            metadata: { currency, import_key: keyOf(o), imported: true },
          })
          .onConflict((oc) => oc.expression(sql`(metadata ->> 'import_key')`).where(sql<boolean>`metadata ->> 'import_key' is not null`).doNothing())
          .returning(["id", "status"])
          .executeTakeFirst();
        if (!inserted) {
          p.outcome = "already";
          continue;
        }
        p.order_id = inserted.id;
        await trx
          .insertInto("purchases_order_items")
          .values(
            o.lines.map((l) => ({
              order_id: inserted.id,
              part_id: null,
              subject_kind: null,
              subject_id: null,
              description: l.description,
              qty: l.qty,
              unit_cost: l.unit_cost,
              consumed_by_module: null,
              consumed_by_entity_type: null,
              consumed_by_entity_id: null,
              metadata: { currency },
            })),
          )
          .execute();
        await log({
          orgId: ctx.orgId,
          userId: ctx.userId,
          action: "order_created",
          ref: { module: "purchases", entityType: "order", entityId: inserted.id },
          diff: { vendor: o.vendor, status: o.status, lines: o.lines.length, imported: true },
        });
        made.push({ id: inserted.id, add: p.adds_stock, arrived: o.status === "arrived" });
      }
    });
    for (const m of made) {
      // event-loss-ok: Orders, shipments and return receipts have their own saved state and stock delivery; this is an optional record-change notice.
      await platform().events.emit("purchases.order.created", { orgId: ctx.orgId, orderId: m.id });
      if (m.arrived) await receiveIfArrived(db, ctx.orgId, m.id, m.add);
    }
    return { ok: true, summary: `Imported ${said}`, counts: { ...counts, new: made.length }, plan, stock_since: stockSince, changed: made.length > 0 };
  });
}
