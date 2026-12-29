// /customers — CRUD for sales customers + a per-customer order-count rollup.
// Sales orders link via orders.customer_id; the legacy customer_name text is
// dual-written from the customer's name (see orders.ts) so cross-module readers
// + pre-link rows keep working.

import { customFieldsToMetadata, withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { Router } from "express";
import { sql } from "kysely";
import { optionalField } from "@cobblr/platform-contract/optional-fields";
import { z } from "zod";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { CUSTOMER_SEARCH } from "../search-columns.js";
import { readableNameField } from "@cobblr/platform-contract/readable-text";
import { instanceOf, sessionUser, tenantContext, tenantDb } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { byName } from "@cobblr/platform-contract/name-order";
import { RECORD_NOTES_MAX } from "@cobblr/platform-contract/record-limits";

export const customersRouter = Router({ mergeParams: true });

const blankIsNone = (max: number) => z.string().trim().max(max).transform((text) => text || null).nullable().optional();

const CustomerCreate = z.object({
  name: readableNameField(200),
  email: z.string().trim().max(320).refine((text) => !text || z.string().email().safeParse(text).success, "That is not an email address.").transform((text) => text || null).nullable().optional(),
  phone: blankIsNone(80),
  address: z.string().max(2_000).nullable().optional(),
  notes: z.string().max(RECORD_NOTES_MAX).nullable().optional(),
  metadata: z.record(z.unknown()).optional(),
  payment_terms: blankIsNone(120),
  tax_status: optionalField(z.enum(["taxable", "exempt", "resale", "foreign"])).transform((v) => v ?? undefined),
  tax_exempt_number: blankIsNone(120),
  credit_limit: z.number().min(0).max(1e11).nullable().optional(),
  required_specs: z.string().max(5_000).nullable().optional(),
  certificate_template: blankIsNone(200),
});
const CustomerUpdate = CustomerCreate.partial();

/** A page of customers, by name, with how many there are. `q` searches the
 *  way Search does (CUSTOMER_SEARCH). */
customersRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const page = readListPage(req.query);
    const term = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
    let q = tenantDb(req)
      .selectFrom("sales_customers as c")
      .where("c.instance", "=", instanceOf(req))
      .select((eb) => [
        "c.id", "c.name", "c.email", "c.phone", "c.address", "c.notes",
        "c.payment_terms", "c.tax_status", "c.tax_exempt_number", "c.credit_limit", "c.required_specs", "c.certificate_template",
        "c.metadata", "c.created_at", "c.updated_at",
        eb.selectFrom("sales_orders as o").select(eb.fn.countAll().as("n"))
          .whereRef("o.customer_id", "=", "c.id").as("order_count"),
        sql<string>`count(*) over()`.as(TOTAL_COLUMN),
      ]);
    if (term) q = q.where((eb) => textSearchWhere(eb, term, { ...CUSTOMER_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.orderBy(byName("c.name")).orderBy("c.id").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    res.json({ ...answer, items: answer.items.map((c) => ({ ...c, credit_limit: c.credit_limit === null ? null : Number(c.credit_limit), order_count: Number(c.order_count ?? 0) })) });
  }),
);

customersRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const customer = await db
      .selectFrom("sales_customers")
      .selectAll()
      .where("id", "=", req.params.id!)
      .where("instance", "=", instanceOf(req))
      .executeTakeFirst();
    if (!customer) {
      res.status(404).json({ error: { code: "not_found", message: "customer not found" } });
      return;
    }
    const orders = await db
      .selectFrom("sales_orders")
      .select(["id", "order_number", "status", "order_date", "fulfilled_at"])
      .where("customer_id", "=", customer.id)
      .where("instance", "=", instanceOf(req))
      .orderBy("order_date", "desc")
      .execute();
    res.json({ ...customer, credit_limit: customer.credit_limit === null ? null : Number(customer.credit_limit), orders, order_count: orders.length });
  }),
);

// AI-REACH: crud
customersRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const parsed = CustomerCreate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(CustomerCreate.shape), "sales:customer", { sameInEveryCollection: true }));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    const ctx = tenantContext(req);
    const session = sessionUser(req);
    const row = await platform().activity.transaction(ctx.org.id, db, async (trx, log) => {
      const row = await trx
        .insertInto("sales_customers")
        .values({ ...parsed.data, instance: instanceOf(req), metadata: parsed.data.metadata ?? {} } as never)
        .returningAll()
        .executeTakeFirstOrThrow();
      await log({
        orgId: ctx.org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "customer_created",
        ref: { module: "sales", entityType: "customer", entityId: row.id },
        diff: { name: row.name, instance: instanceOf(req) },
      });
      return row;
    });
    // event-loss-ok: Order state, stock and money have their own saved receipts; this optional record notice is not fulfilment, shipping or payment itself.
    await platform().events.emit("sales.customer.created", { orgId: ctx.org.id, customerId: row.id, userId: session?.id ?? null });

    res.status(201).json(row);
  }),
);

// AI-REACH: crud
customersRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const parsed = CustomerUpdate.safeParse(await customFieldsToMetadata(req, req.body, Object.keys(CustomerUpdate.shape), "sales:customer", { sameInEveryCollection: true }));
    if (!parsed.success) return badBody(res, parsed.error);
    const db = tenantDb(req);
    // The row as it was: the log says what this edit changed (#4517).
    const before = await db.selectFrom("sales_customers").selectAll().where("id", "=", req.params.id!).where("instance", "=", instanceOf(req)).executeTakeFirst();
    const row = await platform().activity.transaction(tenantContext(req).org.id, db, async (trx, log) => {
      const row = await trx
        .updateTable("sales_customers")
        // Custom fields MERGE into the live row (withMetadataMerged, #3625).
        .set(withMetadataMerged({ ...parsed.data, updated_at: new Date() } as Record<string, unknown>) as never)
        .where("id", "=", req.params.id!)
        .where("instance", "=", instanceOf(req))
        .returningAll()
        .executeTakeFirst();
      if (!row) return row;
      // Renaming a customer re-syncs the legacy customer_name on its orders.
      if (parsed.data.name) {
        await trx
          .updateTable("sales_orders")
          .set({ customer_name: parsed.data.name })
          .where("customer_id", "=", req.params.id!)
          .where("instance", "=", instanceOf(req))
          .execute();
      }
      // The request as sent, on the record's history: the one place a value
      // a later write replaced can still be read back (#3625).
      await log({
        orgId: tenantContext(req).org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "customer_updated",
        ref: { module: "sales", entityType: "customer", entityId: String(req.params.id) },
        diff: parsed.data as Record<string, unknown>,
        before,
      });
      return row;
    });
    if (!row) {
      res.status(404).json({ error: { code: "not_found", message: "customer not found" } });
      return;
    }
    res.json(row);
  }),
);

// AI-REACH: crud
customersRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const db = tenantDb(req);
    const deleted = await platform().activity.transaction(tenantContext(req).org.id, db, async (trx, log) => {
      const deleted = await trx
        .deleteFrom("sales_customers")
        .where("id", "=", req.params.id!)
        .where("instance", "=", instanceOf(req))
        .returning(["id", "name"])
        .executeTakeFirst();
      if (!deleted) return deleted;
      await log({
        orgId: tenantContext(req).org.id,
        userId: sessionUser(req)?.id ?? null,
        action: "customer_deleted",
        ref: { module: "sales", entityType: "customer", entityId: deleted.id },
        diff: { name: deleted.name },
      });
      return deleted;
    });
    if (!deleted) {
      res.status(404).json({ error: { code: "not_found", message: "customer not found" } });
      return;
    }
    res.status(204).end();
  }),
);
