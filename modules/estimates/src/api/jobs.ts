// /jobs: the work itself, and what it took against what was estimated.

import { Router } from "express";
import { sql } from "kysely";
import { platform, textSearchWhere, unreadableFieldsOf } from "@cobblr/platform-contract";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { pagedAnswer, readListPage, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { dayText, sessionUser, tenantContext, tenantDb, type JobStatus } from "../db.js";
import { cancelJob, closeJob, createJob, deleteJob, getJob, jobProgress, planRun, reopenJob, stagesOf, updateJob, type JobRow } from "../jobs.js";
import { CloseBody, JobCreate, JobUpdate } from "../schema.js";
import { JOB_SEARCH } from "../search-columns.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

export const jobsRouter = Router({ mergeParams: true });
const whoOf = (req: import("express").Request) => ({ orgId: tenantContext(req).org.id, userId: sessionUser(req)?.id ?? null });
export const jobView = (r: JobRow) => ({ ...r, qty: Number(r.qty) });
const labelled = <T extends object>(req: import("express").Request, rows: T[]) => platform().entities.withFieldLabels(tenantContext(req).org.id, "estimates:job", rows as Array<T & Record<string, unknown>>);
const STATUSES: readonly JobStatus[] = ["open", "closed", "cancelled"];

jobsRouter.get("/", asyncHandler(async (req, res) => {
  const page = readListPage(req.query, 50);
  const term = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 200) : "";
  const status = STATUSES.find((s) => s === req.query.status);
  let q = tenantDb(req).selectFrom("estimates_jobs")
    .select(["id", "number", "status", "customer_name", "customer_po", "part_name", "part_number", "customer_part", "qty", "currency", "build_id", "planned_id", "order_id", "estimate_id", "closed_at", "created_at"])
    .select(dayText("due_date")).select(sql<string>`count(*) over()`.as(TOTAL_COLUMN));
  if (status) q = q.where("status", "=", status);
  if (term) q = q.where((eb) => textSearchWhere(eb, term, { ...JOB_SEARCH, unreadable: unreadableFieldsOf(req) })!);
  // Open work first, the soonest due at the top; the rest newest first.
  const rows = await q.orderBy(sql`status <> 'open'`).orderBy(sql`case when status = 'open' then estimates_jobs.due_date end asc nulls last`).orderBy("created_at", "desc").orderBy("id").limit(page.limit).offset(page.offset).execute();
  const answer = pagedAnswer(rows, page);
  const stages = await stagesOf(tenantContext(req).org.id, answer.items);
  res.json({ ...answer, items: await labelled(req, answer.items.map((r, i) => ({ ...r, qty: Number(r.qty), stage: stages[i] ?? null }))) });
}));

jobsRouter.get("/:id", asyncHandler(async (req, res) => {
  const job = await getJob(tenantDb(req), req.params.id!);
  const [view] = await labelled(req, [jobView(job)]);
  res.json({ ...view, ...(await jobProgress(tenantDb(req), whoOf(req), job)) });
}));

// AI-REACH: crud
jobsRouter.post("/", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  const parsed = JobCreate.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const made = await createJob(tenantDb(req), whoOf(req), parsed.data);
  res.status(made.reused ? 200 : 201).json({ ...jobView(made.job), routing: made.routing });
}));

// AI-REACH: crud
jobsRouter.patch("/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  const parsed = JobUpdate.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(jobView(await updateJob(tenantDb(req), whoOf(req), req.params.id!, parsed.data)));
}));

// AI-REACH: crud
jobsRouter.delete("/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  await deleteJob(tenantDb(req), whoOf(req), req.params.id!);
  res.status(204).end();
}));

// AI-REACH: action estimates:plan-job
jobsRouter.post("/:id/plan", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:plan-job"))) return;
  const routing = await planRun(tenantDb(req), whoOf(req), req.params.id!);
  if (!routing.ok) { res.status(409).json({ error: { code: routing.code, message: routing.message, ...(routing.module ? { module: routing.module } : {}) } }); return; }
  res.json(jobView(await getJob(tenantDb(req), req.params.id!)));
}));

// AI-REACH: action estimates:close-job
jobsRouter.post("/:id/close", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:close-job"))) return;
  const parsed = CloseBody.safeParse(req.body ?? {});
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(jobView(await closeJob(tenantDb(req), whoOf(req), req.params.id!, parsed.data)));
}));

// AI-REACH: action estimates:reopen-job
jobsRouter.post("/:id/reopen", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:reopen-job"))) return;
  res.json(jobView(await reopenJob(tenantDb(req), whoOf(req), req.params.id!)));
}));

// AI-REACH: action estimates:cancel-job
jobsRouter.post("/:id/cancel", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "estimates:cancel-job"))) return;
  res.json(jobView(await cancelJob(tenantDb(req), whoOf(req), req.params.id!)));
}));
