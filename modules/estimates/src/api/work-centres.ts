// /work-centres: where work is done and what an hour of it costs.

import { Router, type Request } from "express";
import { sql } from "kysely";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { byName } from "@cobblr/platform-contract/name-order";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { jsonb, sessionUser, tenantContext, tenantDb } from "../db.js";
import { gone } from "../refusal.js";
import { WorkCentreCreate, WorkCentreUpdate } from "../schema.js";
import { ask } from "../doors.js";
import { Refusal } from "../refusal.js";
import { datedWorkCentre, datedWorkCentres, workCentreView } from "../work-centres.js";
import { WORK_CENTRE_SEARCH } from "../search-columns.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const workCentresRouter = Router({ mergeParams: true });
const whoOf = (req: Request) => ({ orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null });
const dated = (req: Request, row: Parameters<typeof workCentreView>[0]) => datedWorkCentre(workCentreView(row), whoOf(req));
async function keepRate(req: Request, row: { name: string; labour_rate: unknown; machine_rate: unknown; setup_rate: unknown }, on?: string | null): Promise<void> {
  if (!await platform().entities.listable(tenantContext(req).org.id, "builds:job")) return;
  const r = await ask(whoOf(req), "builds:set-cost-rate", { work_centre: row.name, effective_on: on || await platform().accounts.dayFor(sessionUser(req)?.id ?? null), labour_rate: Number(row.labour_rate), machine_rate: Number(row.machine_rate), setup_rate: row.setup_rate === null ? null : Number(row.setup_rate) });
  if (!r.ok) throw new Refusal("rate_not_saved", r.error ?? "The dated rate was not saved. Open this work centre and save its rate again.");
}
const labelled = <T extends object>(req: Request, rows: T[]) => platform().entities.withFieldLabels(tenantContext(req).org.id, "estimates:work-centre", rows as Array<T & Record<string, unknown>>);

workCentresRouter.get("/", asyncHandler(async (req, res) => {
  const page = readListPage(req.query);
  const term = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
  let q = tenantDb(req).selectFrom("estimates_work_centres").selectAll().select(sql<string>`count(*) over()`.as(TOTAL_COLUMN));
  if (term) q = q.where((eb) => textSearchWhere(eb, term, { ...WORK_CENTRE_SEARCH, unreadable: unreadableFieldsOf(req) })!);
  const answer = pagedAnswer(await q.orderBy(byName("name")).orderBy("id").limit(page.limit).offset(page.offset).execute(), page);
  res.json({ ...answer, items: await labelled(req, await datedWorkCentres(answer.items.map((r) => workCentreView(r as never)), whoOf(req))) });
}));

workCentresRouter.get("/:id", asyncHandler(async (req, res) => {
  const row = await tenantDb(req).selectFrom("estimates_work_centres").selectAll().where("id", "=", req.params.id!).executeTakeFirst();
  if (!row) throw gone("work centre");
  const [view] = await labelled(req, [await dated(req, row)]);
  res.json(view);
}));

// AI-REACH: crud
workCentresRouter.post("/", asyncHandler(async (req, res) => {
  // Rates set what every estimate charges, so they are set by whoever runs the shop.
  if (!requireRole(req, res, ...ADMIN_TIER)) return;
  const parsed = WorkCentreCreate.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const { metadata, rate_effective_on, ...rest } = parsed.data;
  const orgId = tenantContext(req).org.id;
  const row = await platform().activity.transaction(orgId, tenantDb(req), async (trx, log) => {
    const row = await trx.insertInto("estimates_work_centres").values({ ...rest, description: rest.description ?? null, notes: rest.notes ?? null, ...(metadata ? { metadata: jsonb(metadata) } : {}) }).returningAll().executeTakeFirstOrThrow();
    await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "work-centre_created", ref: { module: "estimates", entityType: "work-centre", entityId: row.id }, diff: { name: row.name } });
    return row;
  });
  // One rate alone is a whole answer: the other is nothing an hour, as the list shows it.
  if (typeof rest.labour_rate === "number" || typeof rest.machine_rate === "number") await keepRate(req, row, rate_effective_on);
  res.status(201).json(await dated(req, row));
}));

// AI-REACH: crud
workCentresRouter.patch("/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, ...ADMIN_TIER)) return;
  const parsed = WorkCentreUpdate.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const { rate_effective_on, ...change } = parsed.data;
  const orgId = tenantContext(req).org.id;
  const saved = await platform().activity.transaction(orgId, tenantDb(req), async (trx, log) => {
    const before = await trx.selectFrom("estimates_work_centres").selectAll().where("id", "=", req.params.id!).forUpdate().executeTakeFirst();
    if (!before) throw gone("work centre");
    const row = await trx.updateTable("estimates_work_centres").set(withMetadataMerged({ ...change, updated_at: new Date() } as Record<string, unknown>) as never).where("id", "=", before.id).returningAll().executeTakeFirstOrThrow();
    await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "work-centre_updated", ref: { module: "estimates", entityType: "work-centre", entityId: row.id }, diff: parsed.data as Record<string, unknown>, before });
    return { row, before };
  });
  const { row, before } = saved;
  if (["labour_rate", "machine_rate", "setup_rate"].some((key) => key in change)) {
    const current = await dated(req, before);
    if (!current.rate_missing || typeof change.labour_rate === "number" || typeof change.machine_rate === "number") {
      await keepRate(req, { name: row.name, labour_rate: change.labour_rate ?? current.labour_rate ?? before.labour_rate, machine_rate: change.machine_rate ?? current.machine_rate ?? before.machine_rate, setup_rate: change.setup_rate !== undefined ? change.setup_rate : current.setup_rate }, rate_effective_on);
    }
  }
  res.json(await dated(req, row));
}));

// AI-REACH: crud
workCentresRouter.delete("/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, ...ADMIN_TIER)) return;
  const orgId = tenantContext(req).org.id;
  await platform().activity.transaction(orgId, tenantDb(req), async (trx, log) => {
    const row = await trx.deleteFrom("estimates_work_centres").where("id", "=", req.params.id!).returning(["id", "name"]).executeTakeFirst();
    if (!row) throw gone("work centre");
    await log({ orgId, userId: sessionUser(req)?.id ?? null, action: "work-centre_deleted", ref: { module: "estimates", entityType: "work-centre", entityId: row.id }, diff: { name: row.name } });
  });
  res.status(204).end();
}));
