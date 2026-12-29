import { deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
import { assertShopOwnedSubject } from "./line-subject.js";
import { registerIncomingMaterialsAction } from "./incoming-materials-action.js";
// purchases action handlers. `purchases:draft-po` is the wire target that
// makes "stock that reorders itself" real: when a part runs low (or a user
// taps the button), a DRAFT purchase order lands for the part's USUAL vendor
// at the USUAL quantity — derived from the part's own purchase history, no
// per-part configuration. The human stays in the loop: a draft is
// status:"planned"; approving it (planned → ordered) is the existing orders
// flow, and the existing arrival wire restocks on receipt.
//
// Module-ignorance note: this handler knows `inventory:part` only as an
// entity-kind ID resolved through platform() seams (lookup for the title,
// its own purchases_order_items.part_id for history) — it never touches
// inventory's tables or imports its code.

import { receiveOrderLines } from "../receive.js";
import { receiveShipment } from "../shipments.js";
import { arrivedEverywhere } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import { platform, readListArg, type ActionInvokeContext } from "@cobblr/platform-contract";
import type { OrderStatus, PurchasesDB } from "../db.js";
import { PURCHASED_STATUSES } from "../price-stats.js";
import { registerTakeBackVendor } from "./take-back-vendor-action.js";

let registered = false;

interface DraftPoArgs {
  /** Explicit part — else from the wire's entity / the event payload. */
  partId?: string;
  /** Override the derived quantity. */
  qty?: number;
  /** Override the derived vendor (purchases_vendors.id). */
  vendorId?: string;
}

interface StockLowPayload {
  partId?: string;
  newQty?: number;
  minQty?: number;
}

/** Order statuses that count as "already on its way" — a part with an
 *  un-received line on one of these must not be re-drafted every time
 *  another low-stock event fires. */
const OPEN_STATUSES: OrderStatus[] = ["planned", "ordered", "in-transit"];

export function registerPurchasesActionHandlers(): void {
  registerUndos();
  registerTakeBackVendor();
  if (registered) return;
  registered = true;
  registerIncomingMaterialsAction();

  platform().actions.registerHandler("purchases.draft-po", async (ctx) => {
    const args = (ctx.args as DraftPoArgs | null) ?? {};
    const ev = (ctx.event?.payload as StockLowPayload | null) ?? {};
    // The action's appliesTo predicate (manifest) already guarantees a
    // user-invoked entity IS a part — no kind branch here (module-isolation
    // lint D-module-names-module: naming foreign kinds belongs in the
    // manifest declaration, not handler logic).
    const partId = args.partId ?? ev.partId ?? (ctx.entity?.id || undefined);
    if (!partId) return { ok: true, skipped: "no part in scope" };

    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<PurchasesDB>;

    // 1. Idempotence: if an un-received line for this part already sits on an
    //    open order, the reorder is in flight — don't pile up drafts on every
    //    subsequent decrement below min.
    const inFlight = await db
      .selectFrom("purchases_order_items as i")
      .innerJoin("purchases_orders as o", "o.id", "i.order_id")
      .select("i.id")
      .where("i.part_id", "=", partId)
      .where("i.received_at", "is", null)
      .where("o.status", "in", OPEN_STATUSES)
      .executeTakeFirst();
    if (inFlight) return { ok: true, skipped: "already on an open order" };
    await assertShopOwnedSubject(ctx.orgId, { kind: "inventory:part", id: partId }, true);

    // 2. The USUAL vendor + quantity + cost: the part's most recent purchase
    //    line. History-derived, so it needs zero per-part setup and tracks
    //    reality (switch vendors once and the next draft follows you).
    const usual = await db
      .selectFrom("purchases_order_items as i")
      .innerJoin("purchases_orders as o", "o.id", "i.order_id")
      .select(["i.qty", "i.unit_cost", "i.description", "o.vendor", "o.vendor_id"])
      .where("i.part_id", "=", partId)
      // What was bought, not another draft or a cancelled order, or a draft's
      // own amount becomes the next draft's (price-stats.ts).
      .where("o.status", "in", [...PURCHASED_STATUSES])
      .orderBy("i.created_at", "desc")
      .limit(1)
      .executeTakeFirst();

    // Explicit vendor override wins; else history; else a vendorless draft
    // (the human picks a vendor when approving — still beats forgetting).
    let vendor: string | null = usual?.vendor ?? null;
    let vendorId: string | null = usual?.vendor_id ?? null;
    if (args.vendorId) {
      const v = await db
        .selectFrom("purchases_vendors")
        .select(["id", "name"])
        .where("id", "=", args.vendorId)
        .executeTakeFirst();
      if (v) {
        vendorId = v.id;
        vendor = v.name;
      }
    }
    const qty = args.qty ?? (usual ? Number(usual.qty) : null) ?? (ev.minQty && ev.minQty > 0 ? ev.minQty : 1);

    // The part's display name for the line description (kernel resolver —
    // no reach into inventory's tables).
    const resolved = await platform()
      .entities.lookup(ctx.orgId, "inventory:part", partId)
      .catch(() => null);
    const description = resolved?.title ?? usual?.description ?? "Reorder";

    // 3. One draft per vendor: append to an existing PLANNED order for this
    //    vendor (or the vendorless draft) so a bad week yields one tidy PO,
    //    not ten. Else create the draft.
    let order = await db
      .selectFrom("purchases_orders")
      .select(["id", "vendor"])
      .where("status", "=", "planned")
      .where((eb) => (vendorId ? eb("vendor_id", "=", vendorId) : eb("vendor_id", "is", null)))
      .where(sql<boolean>`coalesce(metadata->>'auto_drafted', '') = 'true'`)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
    let created = false;
    if (!order) {
      // check-then-insert: the only unique key on an order is metadata.import_key, which an auto-drafted order never has, so two of these cannot collide on it
      order = await db
        .insertInto("purchases_orders")
        .values({
          vendor,
          vendor_id: vendorId,
          status: "planned",
          notes: "Auto-drafted by the low-stock wire. Review the lines, then mark it ordered.",
          metadata: { auto_drafted: true },
        })
        .returning(["id", "vendor"])
        .executeTakeFirstOrThrow();
      created = true;
    }

    const item = await db
      .insertInto("purchases_order_items")
      .values({
        order_id: order.id,
        part_id: partId,
        description,
        qty,
        unit_cost: usual?.unit_cost != null ? Number(usual.unit_cost) : null,
        metadata: { auto_drafted: true, low_stock_qty: ev.newQty ?? null },
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    if (created) {
      // event-loss-ok: Orders, shipments and return receipts have their own saved state and stock delivery; this is an optional record-change notice.
      await platform().events.emit("purchases.order.created", {
        orgId: ctx.orgId,
        orderId: order.id,
      });
    }
    return {
      ok: true,
      order_id: order.id,
      item_id: item.id,
      vendor: vendor ?? "(pick a vendor when approving)",
      qty,
      created_order: created,
    };
  });

  // The answer to the arrival sweep's question, in one tap.
  //
  // Setting status to 'arrived' is what the existing PATCH already does, and
  // what emits purchases.order.arrived plus one order_item.received per mapped
  // line — the wire that bumps stock. This exists so the answer is a BUTTON on
  // the order (and something an agent can invoke) rather than a status dropdown
  // plus a date picker, because it is asked of people who were interrupted to
  // answer it.
  platform().actions.registerHandler("purchases.mark-arrived", async (ctx) => {
    // "All arrived" on a card that asks about several orders at once: each
    // goes through the same one-order door, so an order already in hand is
    // skipped and the rest still land.
    const many = readListArg(ctx.args ?? undefined, "orderIds");
    if (many.length > 0) {
      const results = [];
      for (const id of many) results.push(await markOrderArrived(ctx, { ...(ctx.args as object), orderId: id } as never));
      return { ok: true, orders: results.length, arrived: results.filter((r) => !(r as { skipped?: unknown }).skipped).length, results };
    }
    // The ambient record is the fallback subject: run from an order's own page.
    const args = ((ctx.args as { orderId?: string } | null) ?? {}) as { orderId?: string };
    return markOrderArrived(ctx, { ...args, orderId: args.orderId ?? (ctx.entity?.id || undefined) } as never);
  });
}

async function markOrderArrived(
  ctx: ActionInvokeContext,
  args: { orderId?: string; shipmentId?: string; arrivedOn?: string; add_to_stock?: unknown },
): Promise<Record<string, unknown>> {
  const orderId = args.orderId ?? (ctx.entity?.id || undefined);
  if (!orderId) return { ok: true, skipped: "no order in scope" };

  const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<PurchasesDB>;
  // One parcel of several turned up: its lines, and the order only once
  // nothing else on it is still to come.
  if (args.shipmentId) {
    const out = await receiveShipment(db, ctx.orgId, orderId, args.shipmentId, args.arrivedOn ?? arrivedEverywhere(new Date()));
    return { ok: true, order_id: orderId, shipment_id: args.shipmentId, lines_received: out.received, order_arrived: out.orderArrived };
  }
  const before = await db
    .selectFrom("purchases_orders")
    .select(["id", "status", "arrived_at"])
    .where("id", "=", orderId)
    .executeTakeFirst();
  if (!before) return { ok: false, error: "order not found" };
  // Idempotent: answering twice (two devices, or a stale notification) must
  // not re-emit the arrival and double-bump stock.
  if (before.status === "arrived") {
    const at = before.arrived_at as Date | string | null;
    const on = at instanceof Date ? at.toISOString().slice(0, 10) : at ? String(at).slice(0, 10) : arrivedEverywhere(new Date());
    await receiveOrderLines(db, ctx.orgId, orderId, on);
    return { ok: true, skipped: "already arrived" };
  }

  // NOT the UTC day: pressing "Yes, it turned up" at 8pm US Eastern stamped
  // TOMORROW's date. arrivedEverywhere lags, never leads.
  const arrivedOn = args.arrivedOn ?? arrivedEverywhere(new Date());
  await db
    .updateTable("purchases_orders")
    .set({
      status: "arrived" as OrderStatus,
      arrived_at: arrivedOn,
      ...(typeof args.add_to_stock === "boolean" ? { add_to_stock: args.add_to_stock } : {}),
      updated_at: new Date(),
    } as never)
    .where("id", "=", orderId)
    .execute();

  await deliverKeptEvents(ctx.orgId, db, [`purchases:${orderId}`]);

  // The lines not yet received are received now, the same way the status
  // dropdown receives them (receive.ts).
  const received = await receiveOrderLines(db, ctx.orgId, orderId, arrivedOn);

  return { ok: true, order_id: orderId, arrived_at: arrivedOn, lines_received: received };
}

function registerUndos(): void {
  // A draft this run made is deleted whole, through the record rail; a line
  // added to an existing draft is removed on its own.
  platform().actions.registerUndo("purchases.draft-po", (result) => {
    const r = result as { ok?: unknown; skipped?: unknown; order_id?: unknown; item_id?: unknown; created_order?: unknown } | null;
    if (r?.ok !== true || r.skipped) return null;
    if (r.created_order && typeof r.order_id === "string") return { tool: "delete", entity_kind: "purchases:order", entity_id: r.order_id };
    if (typeof r.item_id === "string") return { action_id: "purchases:remove-line", args: { line_id: r.item_id } };
    return null;
  });
}
