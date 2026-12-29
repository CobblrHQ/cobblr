// /estimates: price a part at several quantities, quote it, and take the yes.

import { Router, type Request } from "express";
import { sql } from "kysely";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { dayText, sessionUser, tenantContext, tenantDb, type EstimateStatus } from "../db.js";
import type { Who } from "../doors.js";
import { acceptEstimate, copyEstimate, createEstimate, declineEstimate, deleteEstimate, estimateFromJob, getEstimate, lastJobOf, newVersion, numbersOf, priced, quoteEstimate, updateEstimate, type EstimateRow } from "../estimates.js";
import { createJob } from "../jobs.js";
import { AcceptBody, EstimateCreate, EstimateUpdate, QuoteBody } from "../schema.js";
import { ESTIMATE_SEARCH } from "../search-columns.js";
import { jobView } from "./jobs.js";
import { ratesFrom } from "../pricing.js";
import { workCentres } from "../work-centres.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const estimatesRouter = Router({ mergeParams: true });
export const whoOf = (req: Request): Who => ({ orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null });

/** One estimate as its page reads it: its prices, what is missing, its other versions, its job, and the last job of the part. */
export async function estimateView(req: Request, row: EstimateRow) {
  const db = tenantDb(req);
  const [{ prices, missing }, versions, job, last] = await Promise.all([
    priced(db, row, whoOf(req)),
    db.selectFrom("estimates_estimates").select(["id", "version", "status"]).where("family_id", "=", row.family_id).orderBy("version").execute(),
    db.selectFrom("estimates_jobs").select(["id", "number", "status"]).where("estimate_id", "=", row.id).where("status", "!=", "cancelled").executeTakeFirst(),
    lastJobOf(db, row),
  ]);
  return { ...numbersOf(row), prices, missing, versions, job: job ?? null, last_job: last ? { id: last.id, number: last.number, qty: Number(last.qty), closed_at: last.closed_at, estimated: last.comparison!.compared.estimated, actual: last.comparison!.compared.actual, scrap: last.comparison!.scrap } : null };
}

const labelled = <T extends object>(req: Request, rows: T[]) => platform().entities.withFieldLabels(tenantContext(req).org.id, "estimates:estimate", rows as Array<T & Record<string, unknown>>);

const STATUSES: readonly EstimateStatus[] = ["draft", "quoted", "accepted", "declined"];

estimatesRouter.get("/", asyncHandler(async (req, res) => {
  const page = readListPage(req.query, 50);
  const term = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
  const status = STATUSES.find((s) => s === req.query.status);
  const db = tenantDb(req);
  // The version that stands; the ones it replaced are listed on it.
  let q = db.selectFrom("estimates_estimates").selectAll().select(dayText("valid_until")).select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).where("superseded_by", "is", null);
  if (status) q = q.where("status", "=", status);
  if (term) q = q.where((eb) => textSearchWhere(eb, term, { ...ESTIMATE_SEARCH, unreadable: unreadableFieldsOf(req) })!);
  const answer = pagedAnswer(await q.orderBy("created_at", "desc").orderBy("id").limit(page.limit).offset(page.offset).execute(), page);
  // One look at the rates for the whole page of estimates.
  const rates = ratesFrom(await workCentres(db, { who: whoOf(req) }));
  const items = await Promise.all(answer.items.map(async (r) => {
    const row = r as unknown as EstimateRow;
    const { prices, missing } = await priced(db, row, whoOf(req), rates);
    return { id: row.id, number: row.number, version: row.version, status: row.status, customer_name: row.customer_name, part_name: row.part_name, part_number: row.part_number, currency: row.currency, valid_until: row.valid_until, created_at: row.created_at, prices: prices.map((p) => ({ qty: p.qty, unit_price: p.unit_price, total: p.total })), missing: missing.length };
  }));
  res.json({ ...answer, items: await labelled(req, items) });
}));

estimatesRouter.get("/:id", asyncHandler(async (req, res) => {
  const [view] = await labelled(req, [await estimateView(req, await getEstimate(tenantDb(req), req.params.id!))]);
  res.json(view);
}));

// AI-REACH: crud
estimatesRouter.post("/", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  const parsed = EstimateCreate.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.status(201).json(await estimateView(req, await createEstimate(tenantDb(req), whoOf(req), parsed.data)));
}));

// AI-REACH: crud
estimatesRouter.patch("/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  const parsed = EstimateUpdate.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await estimateView(req, await updateEstimate(tenantDb(req), whoOf(req), req.params.id!, parsed.data)));
}));

// AI-REACH: crud
estimatesRouter.delete("/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  await deleteEstimate(tenantDb(req), whoOf(req), req.params.id!);
  res.status(204).end();
}));

// AI-REACH: action estimates:new-version
estimatesRouter.post("/:id/versions", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:new-version"))) return;
  res.status(201).json(await estimateView(req, await newVersion(tenantDb(req), whoOf(req), req.params.id!)));
}));

// AI-REACH: action estimates:copy-estimate
estimatesRouter.post("/:id/copy", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:copy-estimate"))) return;
  res.status(201).json(await estimateView(req, await copyEstimate(tenantDb(req), whoOf(req), req.params.id!)));
}));

// AI-REACH: action estimates:estimate-from-job
estimatesRouter.post("/from-job/:jobId", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:estimate-from-job"))) return;
  res.status(201).json(await estimateView(req, await estimateFromJob(tenantDb(req), whoOf(req), req.params.jobId!)));
}));

// AI-REACH: action estimates:quote-estimate
estimatesRouter.post("/:id/quote", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:quote-estimate"))) return;
  const parsed = QuoteBody.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const { estimate, ...rest } = await quoteEstimate(tenantDb(req), whoOf(req), req.params.id!, parsed.data);
  res.json({ ...rest, estimate: await estimateView(req, estimate) });
}));

// AI-REACH: action estimates:accept-estimate
estimatesRouter.post("/:id/accept", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:accept-estimate"))) return;
  const parsed = AcceptBody.safeParse(req.body ?? {});
  if (!parsed.success) return badBody(res, parsed.error);
  const db = tenantDb(req);
  const who = whoOf(req);
  await acceptEstimate(db, who, req.params.id!, parsed.data);
  const made = await createJob(db, who, { estimate_id: req.params.id!, due_date: parsed.data.due_date });
  res.json({ job: jobView(made.job), routing: made.routing });
}));

// AI-REACH: action estimates:decline-estimate
estimatesRouter.post("/:id/decline", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:decline-estimate"))) return;
  res.json(await estimateView(req, await declineEstimate(tenantDb(req), whoOf(req), req.params.id!)));
}));
