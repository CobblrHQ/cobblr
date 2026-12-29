import { receiptPending } from "../receipt-pending.js";
import { orderFigures, combineOrderTotals } from "../order-money.js";
import { countsAsBought } from "../price-stats.js";
// /vendors — purchasing-depth: vendors as a managed entity (was free text on
// each order). CRUD + a per-vendor order-count + total-spend rollup, and the
// "orders from this vendor" list. Orders link via orders.vendor_id; the legacy
// orders.vendor text is dual-written from the vendor name (see orders.ts) so
// cross-module readers + pre-vendor rows keep working.

import { Router } from "express";
import { sql } from "kysely";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { instanceOf, sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { routeUnknownToMetadata, refuseUnknownFields, withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { byName } from "@cobblr/platform-contract/name-order";
import { webLink } from "@cobblr/platform-contract/web-link";

export const vendorsRouter = Router({ mergeParams: true });

// Block the read-only `guest` role from every mutating request on this
// router. (Audit 2026-06-26 P0 #1.)
vendorsRouter.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
  }
  next();
});

const VendorCreate = z.object({
  name: z.string().min(1).max(200),
  website: webLink().max(500).nullable().optional(),
  account_number: z.string().max(160).nullable().optional(),
  contact: z.string().max(500).nullable().optional(),
  lead_time_days: z.number().int().nonnegative().max(3650).nullable().optional(),
  notes: z.string().max(8_000).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
});
const VendorUpdate = VendorCreate.partial();
const VENDOR_NATIVE_KEYS = new Set(Object.keys(VendorCreate.shape));

// List with rollup: order_count + total_spend (total_cost over that vendor's orders).
vendorsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const items = await db
      .selectFrom("purchases_vendors as v")
      .where("v.instance", "=", instanceOf(req))
      .select((eb) => [
        "v.id", "v.name", "v.website", "v.account_number", "v.contact",
        "v.lead_time_days", "v.notes", "v.metadata", "v.created_at", "v.updated_at",
        eb.selectFrom("purchases_orders as o").select(eb.fn.countAll().as("c"))
          .whereRef("o.vendor_id", "=", "v.id").as("order_count"),
      ])
      .orderBy(byName("v.name"))
      .execute();
    const orgId = tenantContext(req).org.id;
    const orders = items.length ? await orderFigures(orgId, db, await db.selectFrom("purchases_orders").selectAll().select(receiptPending().as("stock_pending")).where("instance", "=", instanceOf(req)).where("vendor_id", "in", items.map((v) => v.id)).execute()) : [];
    const currency = await platform().money.currency(orgId);
    res.json({
      items: items.map((v) => {
        const spend = combineOrderTotals(orders.filter((o) => o.vendor_id === v.id && countsAsBought(o.status)).map((o) => o.money_total), currency);
        return { ...v, order_count: Number(v.order_count ?? 0), total_spend: spend.amount, currency, money_total: spend };
      }),
    });
  }),
);

vendorsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id!;
    const db = tenantDb(req);
    const vendor = await db
      .selectFrom("purchases_vendors")
      .selectAll()
      .where("id", "=", id)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!vendor) {
      res.status(404).json({ error: { code: "not_found", message: "vendor not found" } });
      return;
    }
    const orders = await db
      .selectFrom("purchases_orders as o")
      .selectAll("o")
      .select(receiptPending("o.id").as("stock_pending"))
      .where("o.vendor_id", "=", id)
      .where("o.instance", "=", instanceOf(req))
      .orderBy("o.ordered_at", "desc")
      .execute();
    const priced = await orderFigures(tenantContext(req).org.id, db, orders);
    const currency = await platform().money.currency(tenantContext(req).org.id);
    const sum = combineOrderTotals(priced.filter((o) => countsAsBought(o.status)).map((o) => o.money_total), currency);
    res.json({ ...vendor, orders: priced, order_count: priced.length, total_spend: sum.amount, currency, money_total: sum });
  }),
);

// AI-REACH: crud
vendorsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    await refuseUnknownFields(req, req.body, VENDOR_NATIVE_KEYS, "purchases:vendor");
    const routed = routeUnknownToMetadata(req.body, VENDOR_NATIVE_KEYS);
    const parsed = VendorCreate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);
    const inserted = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const inserted = await trx
        .insertInto("purchases_vendors")
        .values({ ...parsed.data, instance: instanceOf(req), metadata: parsed.data.metadata ?? {} } as never)
        .returningAll()
        .executeTakeFirstOrThrow();
      await log({
        orgId: ctx.org.id,
        userId: session.id,
        action: "vendor_created",
        ref: { module: "purchases", entityType: "vendor", entityId: inserted.id },
        diff: { name: inserted.name },
      });
      return inserted;
    });
    // event-loss-ok: Orders, shipments and return receipts have their own saved state and stock delivery; this is an optional record-change notice.
    platform().events.emit("purchases.vendor.created", { orgId: ctx.org.id, vendorId: inserted.id });
    // Its Undo, issued to the person who made it (purchases:take-back-vendor,
    // #9383). Made from an order's own Vendor field (`for_order`), the order
    // takes it at once, so the Undo takes it off that order again and removes
    // it; it refuses only while ANOTHER order names the vendor.
    const forOrder = typeof req.query.for_order === "string" && /^[0-9a-f-]{36}$/i.test(req.query.for_order) ? req.query.for_order : null;
    const undo = await platform().actions.issueUndos(ctx.org.id, session.id, [
      { action_id: "purchases:take-back-vendor", args: { vendor_id: inserted.id, ...(forOrder ? { order_id: forOrder } : {}) }, entity_kind: "purchases:vendor", entity_id: inserted.id },
    ]);
    res.status(201).json({ ...inserted, undo });
  }),
);

// AI-REACH: crud
vendorsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id!;
    await refuseUnknownFields(req, req.body, VENDOR_NATIVE_KEYS, "purchases:vendor");
    const routed = routeUnknownToMetadata(req.body, VENDOR_NATIVE_KEYS);
    const parsed = VendorUpdate.safeParse(routed);
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);
    // The row as it was: the log says what this edit changed (#4517).
    const before = await db.selectFrom("purchases_vendors").selectAll().where("id", "=", id).where("instance", "=", instanceOf(req)).executeTakeFirst();
    const updated = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const updated = await trx
        .updateTable("purchases_vendors")
        // Custom fields MERGE into the live row (withMetadataMerged, #3625).
        .set(withMetadataMerged({ ...parsed.data, updated_at: new Date() } as Record<string, unknown>) as never)
        .where("id", "=", id)
        .where("instance", "=", instanceOf(req))
        .returningAll()
        .executeTakeFirst();
      if (!updated) return updated;
      // Renaming a vendor re-syncs the legacy `vendor` text on its linked orders
      // so cross-module readers + the orders list stay consistent.
      if (parsed.data.name) {
        await trx
          .updateTable("purchases_orders")
          .set({ vendor: parsed.data.name })
          .where("vendor_id", "=", id)
          .where("instance", "=", instanceOf(req))
          .execute();
      }
      await log({
        orgId: ctx.org.id,
        userId: session.id,
        action: "vendor_updated",
        ref: { module: "purchases", entityType: "vendor", entityId: id },
        diff: parsed.data,
        before,
      });
      return updated;
    });
    if (!updated) {
      res.status(404).json({ error: { code: "not_found", message: "vendor not found" } });
      return;
    }
    res.json(updated);
  }),
);

// AI-REACH: crud
vendorsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    // A vendor carries the spend of every order linked to it: removing it is
    // an owner's or admin's.
    if (!requireRole(req, res, "owner", "admin")) return;
    const id = req.params.id!;
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);
    // orders.vendor_id → null via the FK (on delete set null); the legacy
    // `vendor` text on those orders is left intact so they still read sensibly.
    const deleted = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const deleted = await trx
        .deleteFrom("purchases_vendors")
        .where("id", "=", id)
        .where("instance", "=", instanceOf(req))
        .returning("id")
        .executeTakeFirst();
      if (!deleted) return deleted;
      await log({
        orgId: ctx.org.id,
        userId: session.id,
        action: "vendor_deleted",
        ref: { module: "purchases", entityType: "vendor", entityId: id },
        diff: {},
      });
      return deleted;
    });
    if (!deleted) {
      res.status(404).json({ error: { code: "not_found", message: "vendor not found" } });
      return;
    }
    res.status(204).end();
  }),
);
