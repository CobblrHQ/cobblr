// Inspection plans. Mounted at /api/v1/orgs/:slug/modules/quality/plans.
import { Router } from "express";
import { sql } from "kysely";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { byName } from "@cobblr/platform-contract/name-order";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { PlanCreate, planSubject, PlanUpdate } from "../plans.js";
import { PLAN_SEARCH } from "../search-columns.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const plansRouter = Router({ mergeParams: true });
const gone = { error: { code: "not_found", message: "That inspection plan is not here any more." } };

plansRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const page = readListPage(req.query);
    let q = tenantDb(req).selectFrom("quality_plans").selectAll();
    const term = typeof req.query.q === "string" ? req.query.q : "";
    if (term.trim()) q = q.where((eb) => textSearchWhere(eb, term, { ...PLAN_SEARCH, unreadable: unreadableFieldsOf(req) }));
    const rows = await q.select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).orderBy("active", "desc").orderBy(byName("name")).orderBy("id").limit(page.limit).offset(page.offset).execute();
    const answer = pagedAnswer(rows, page);
    res.json({ ...answer, items: await platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:plan", answer.items) });
  }),
);

plansRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "guest")) return;
    const row = await tenantDb(req).selectFrom("quality_plans").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
    if (!row) return void res.status(404).json(gone);
    res.json((await platform().entities.withFieldLabels(tenantContext(req).org.id, "quality:plan", [row]))[0]);
  }),
);

// AI-REACH: crud
plansRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = PlanCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const orgId = tenantContext(req).org.id;
    const { subject_kind, subject_id, sampling, characteristics, metadata, ...rest } = parsed.data;
    const subject = await planSubject(orgId, subject_kind, subject_id);
    const db = tenantDb(req);
    const row = await platform().activity.transaction(orgId, db, async (trx, log) => {
      const row = await trx
        .insertInto("quality_plans")
        .values({ ...rest, description: rest.description ?? null, step: rest.step ?? null, ...subject, sampling: JSON.stringify(sampling), characteristics: JSON.stringify(characteristics), metadata: JSON.stringify(metadata ?? {}) as never })
        .returningAll()
        .executeTakeFirstOrThrow();
      await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "plan_created", ref: { module: "quality", entityType: "plan", entityId: row.id }, diff: { name: row.name } });
      return row;
    });
    res.status(201).json(row);
  }),
);

// AI-REACH: crud
plansRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const parsed = PlanUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const orgId = tenantContext(req).org.id;
    const { subject_kind, subject_id, sampling, characteristics, metadata, ...rest } = parsed.data;
    const patch = {
      ...rest,
      ...(subject_id !== undefined ? await planSubject(orgId, subject_kind, subject_id) : {}),
      ...(sampling ? { sampling: JSON.stringify(sampling) } : {}),
      ...(characteristics ? { characteristics: JSON.stringify(characteristics) } : {}),
      ...(metadata ? { metadata: platform().db.mergeJsonb("metadata", metadata) as never } : {}),
      updated_at: new Date(),
    };
    const db = tenantDb(req);
    const row = await platform().activity.transaction(orgId, db, async (trx, log) => {
      const before = await trx.selectFrom("quality_plans").selectAll().where("id", "=", req.params.id!).forUpdate().executeTakeFirst();
      if (!before) return null;
      const row = await trx.updateTable("quality_plans").set(patch).where("id", "=", before.id).returningAll().executeTakeFirstOrThrow();
      await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "plan_updated", ref: { module: "quality", entityType: "plan", entityId: row.id }, diff: parsed.data as Record<string, unknown>, before });
      return row;
    });
    if (!row) return void res.status(404).json(gone);
    res.json(row);
  }),
);

// AI-REACH: crud
plansRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "member")) return;
    const orgId = tenantContext(req).org.id;
    const db = tenantDb(req);
    // Its inspections stay: each keeps the checks it was judged against.
    const row = await platform().activity.transaction(orgId, db, async (trx, log) => {
      const row = await trx.deleteFrom("quality_plans").where("id", "=", req.params.id!).returning(["id", "name"]).executeTakeFirst();
      if (row) await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "plan_deleted", ref: { module: "quality", entityType: "plan", entityId: row.id }, diff: { name: row.name } });
      return row;
    });
    if (!row) return void res.status(404).json(gone);
    res.status(204).end();
  }),
);
