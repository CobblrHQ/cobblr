import { unreadableFieldsOf } from "@cobblr/platform-contract";
import { invokeCostAction } from "./costs.js";
import { optionalText } from "@cobblr/platform-contract/optional-fields";
// Jobs on the shop floor over HTTP. Each write gates on the action of the same
// verb (job-actions.ts) and runs the same body in ../jobs.ts.
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { readListPage } from "@cobblr/platform-contract/list-page";
import { instantFromInput } from "@cobblr/platform-contract/day";
import { publicBaseUrl } from "@cobblr/platform-contract/public-url";
import { Router } from "express";
import type { Request } from "express";
import { z } from "zod";
import { sessionUser, tenantContext, tenantDb } from "../db.js";
import { changeOperation, closeShort, createJob, floorPolicy, floorQueue, jobHistory, keepsWorkers, listJobs, nameWorking, pauseOperation, readyToRelease, runningSteps, queueFor, readJob, readJobNow, releasePlan, reportOperation, saveFloorPolicy, splitJob, startOperation, stopWorkerTimers, takeBackReport, whoIs, withStops, type Who } from "../jobs.js";
import { printTraveler } from "../print-traveler.js";
import { travelerLeaves } from "../traveler.js";
import { changeJob } from "./build-steps.js";
import { asyncHandler, badBody, requireRole } from "./util.js";

import { EstimateMarkup, saveEstimateMarkup } from "../estimate-settings.js";

export const jobsRouter = Router({ mergeParams: true });

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Text = (max: number) => z.string().max(max).nullable().optional();
const Operation = z.object({
  name: z.string().trim().min(1).max(200),
  description: Text(8_000),
  setup_minutes: z.number().nonnegative().nullable().optional(),
  est_minutes: z.number().nonnegative().nullable().optional(),
  work_centre: Text(120),
  required_skill: Text(120),
  resource_module: Text(64),
  resource_type: Text(64),
  resource_id: Text(200),
});
export const ReleaseBody = z.object({
  job_no: Text(60),
  customer: Text(200),
  customer_po: Text(120),
  part_label: Text(200),
  spec: Text(2_000),
  notes: Text(2_000),
  operations: z.array(Operation).max(200).optional(), // none-refused-ok: leave it out to use the build's own routing
});
export const JobBody = ReleaseBody.extend({
  build_id: z.string().uuid().nullable().optional(),
  part: Text(200),
  qty: z.number().positive(),
  due_date: Day.nullable().optional(),
  priority: z.number().int().nullable().optional(),
  source_kind: Text(120),
  source_id: Text(200),
});
const Worker = z.object({ worker_id: z.string().uuid().nullable().optional(), worker_session: optionalText(2048) });
const Count = z.number().nonnegative().nullable().optional();
export const ReportBody = Worker.extend({ good: Count, scrap: Count, rework: Count, reason: Text(2_000), request_key: Text(120) });
export const SplitBody = Worker.extend({ operation: z.string().min(1).max(200), qty: z.number().positive(), reason: Text(2_000), back_to: Text(200), rework_step: Text(200) });
export const RulesBody = z.object({
  allow_out_of_sequence: z.boolean().optional(), // none-refused-ok: a rule is on or off
  over_report_pct: z.number().min(0).max(100).optional(), // none-refused-ok: no allowance is 0
  scrap_limit_pct: z.number().min(0).max(100).nullable().optional(),
});

// HOST-OK: only when no public address is configured (a laptop, a rig): a printed QR outlives the request.
const baseOf = (req: Request): string => publicBaseUrl() || `${req.protocol}://${req.headers.host ?? "localhost"}`;

const actor = (req: Request, workerId?: string | null): Promise<Who> => whoIs(tenantContext(req).org.id, sessionUser(req)?.id ?? null, workerId, req.get("X-Worker-Session") ?? req.body?.worker_session);

jobsRouter.get("/jobs", asyncHandler(async (req, res) => {
  const page = readListPage(req.query, 100);
  const s = String(req.query.status ?? "open");
  const text = (k: string) => (typeof req.query[k] === "string" && req.query[k] ? String(req.query[k]) : undefined);
  const listed = await listJobs(tenantDb(req), { ...page, unreadable: unreadableFieldsOf(req), status: s === "closed" || s === "all" ? s : "open", q: text("q"), build_id: text("build_id"), source_kind: text("source_kind"), source_id: text("source_id") });
  const db = tenantDb(req);
  const org = tenantContext(req).org.id;
  const ready = s === "open" && page.offset === 0 && !text("build_id") && !text("source_id") ? await readyToRelease(db, text("q"), unreadableFieldsOf(req)) : [];
  res.json({ ...listed, items: s === "open" ? await withStops(db, org, listed.items, (j) => j.id) : listed.items, ready_to_release: await withStops(db, org, ready, (r) => r.planned_id) });
}));

// AI-ACTION: builds:create-job
jobsRouter.post("/jobs", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:create-job"))) return;
  const parsed = JobBody.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const out = await createJob(tenantDb(req), tenantContext(req).org.id, await actor(req), parsed.data);
  res.status(out.created ? 201 : 200).json(out);
}));

// AI-ACTION: builds:release-job
jobsRouter.post("/planned/:pid/release", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:release-job"))) return;
  const parsed = ReleaseBody.safeParse(req.body ?? {});
  if (!parsed.success) return badBody(res, parsed.error);
  res.status(201).json(await releasePlan(tenantDb(req), tenantContext(req).org.id, await actor(req), req.params.pid!, parsed.data));
}));

// AI-ACTION: builds:job-cost
jobsRouter.get("/jobs/:id/cost", asyncHandler(async (req, res) => {
  const answer = await invokeCostAction(req, "builds:job-cost", {}, { kind: "builds:job", id: req.params.id! });
  res.json(answer);
}));

jobsRouter.get("/jobs/:id", asyncHandler(async (req, res) => {
  const job = z.string().uuid().safeParse(req.params.id).success ? await readJobNow(tenantDb(req), tenantContext(req).org.id, req.params.id!) : null;
  if (!job) return void res.status(404).json({ error: { code: "not_found", message: "That job is not here." } });
  res.json(job);
}));

const JobEdit = z.object({
  customer: Text(200), customer_po: Text(120), part_label: Text(200), spec: Text(2_000), notes: Text(2_000),
  qty: z.number().positive().optional(), // none-refused-ok: a job always has a quantity
  due_date: Day.nullable().optional(),
  priority: z.number().int().optional(), // none-refused-ok: no urgency is 0
  metadata: z.record(z.unknown()).optional(), // none-refused-ok: no custom fields changed
});
// AI-REACH: crud
jobsRouter.patch("/jobs/:id", asyncHandler(async (req, res) => {
  if (!requireRole(req, res, "owner", "admin", "member")) return;
  const parsed = JobEdit.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const db = tenantDb(req);
  if (!(await changeJob(db, tenantContext(req).org.id, req.params.id!, parsed.data, sessionUser(req)?.id ?? null))) return void res.status(404).json({ error: { code: "not_found", message: "That job is not here." } });
  res.json(await readJob(db, req.params.id!));
}));

jobsRouter.get("/jobs/:id/history", asyncHandler(async (req, res) => {
  // list-cap-ok: the latest 500 changes of one job, newest first
  res.json({ items: await jobHistory(tenantDb(req), req.params.id!) });
}));

// AI-ACTION: builds:start-operation
jobsRouter.post("/jobs/:id/operations/:opId/start", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:start-operation"))) return;
  const parsed = Worker.extend({ kind: z.enum(["labor", "setup"]).optional() /* none-refused-ok: time is labour unless it says setup */ }).safeParse(req.body ?? {});
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await startOperation(tenantDb(req), tenantContext(req).org.id, await actor(req, parsed.data.worker_id), req.params.id!, req.params.opId!, parsed.data.kind));
}));

// AI-ACTION: builds:pause-operation
jobsRouter.post("/jobs/:id/operations/:opId/pause", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:pause-operation"))) return;
  const parsed = Worker.extend({ reason: Text(2_000) }).safeParse(req.body ?? {});
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await pauseOperation(tenantDb(req), tenantContext(req).org.id, await actor(req, parsed.data.worker_id), req.params.id!, req.params.opId!, parsed.data.reason));
}));

// AI-ACTION: builds:stop-worker-timers
// UI-REACH: clocking out calls it, from the clock screen; no one stops timers on their own
jobsRouter.post("/workers/:workerId/stop-timers", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:stop-worker-timers"))) return;
  const parsed = z.object({ at: z.string().datetime({ offset: true }).optional() }).safeParse(req.body ?? {});
  if (!parsed.success) return badBody(res, parsed.error);
  res.json({ stopped: await stopWorkerTimers(tenantDb(req), tenantContext(req).org.id, await actor(req), req.params.workerId!, instantFromInput(parsed.data.at) ?? new Date()) });
}));

// AI-ACTION: builds:report-operation
jobsRouter.post("/jobs/:id/operations/:opId/report", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:report-operation"))) return;
  const parsed = ReportBody.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  const { worker_id, good, scrap, rework, reason, request_key } = parsed.data;
  res.status(201).json(await reportOperation(tenantDb(req), tenantContext(req).org.id, await actor(req, worker_id), req.params.id!, req.params.opId!, { good: good ?? 0, scrap: scrap ?? 0, rework: rework ?? 0, reason, request_key }));
}));

// UI-SCREEN: /builds/jobs/:id offers it as the Undo of a saved count
// AI-ACTION: builds:take-back-report
jobsRouter.post("/jobs/:id/reports/take-back", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:take-back-report"))) return;
  const parsed = Worker.extend({ report: z.array(z.string().uuid()).min(1).max(3) }).safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await takeBackReport(tenantDb(req), tenantContext(req).org.id, await actor(req, parsed.data.worker_id), req.params.id!, parsed.data.report));
}));

// AI-ACTION: builds:change-operation
jobsRouter.post("/jobs/:id/operations/:opId/change", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:change-operation"))) return;
  const parsed = Worker.extend({ change: z.enum(["block", "unblock", "skip", "reopen"]), reason: Text(2_000) }).safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await changeOperation(tenantDb(req), tenantContext(req).org.id, await actor(req, parsed.data.worker_id), req.params.id!, req.params.opId!, parsed.data.change, { reason: parsed.data.reason }));
}));

// AI-ACTION: builds:split-job
jobsRouter.post("/jobs/:id/split", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:split-job"))) return;
  const parsed = SplitBody.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.status(201).json(await splitJob(tenantDb(req), tenantContext(req).org.id, await actor(req, parsed.data.worker_id), req.params.id!, parsed.data));
}));

// AI-ACTION: builds:close-job-short
jobsRouter.post("/jobs/:id/close-short", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:close-job-short"))) return;
  const parsed = Worker.extend({ reason: z.string().trim().min(1).max(2_000) }).safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await closeShort(tenantDb(req), tenantContext(req).org.id, await actor(req, parsed.data.worker_id), req.params.id!, parsed.data.reason));
}));

jobsRouter.get("/jobs/:id/traveler.pdf", asyncHandler(async (req, res) => {
  const job = z.string().uuid().safeParse(req.params.id).success ? await readJob(tenantDb(req), req.params.id!) : null;
  if (!job) return void res.status(404).json({ error: { code: "not_found", message: "That job is not here." } });
  const pdf = await travelerLeaves(tenantContext(req).org.id, job, { base: baseOf(req), slug: tenantContext(req).org.slug }, "Download");
  res.type("application/pdf").attachment(`traveler-${job.job_no}.pdf`).send(Buffer.from(pdf));
}));

// AI-ACTION: builds:print-traveler
jobsRouter.post("/jobs/:id/traveler/print", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:print-traveler"))) return;
  const parsed = z.object({ printer: Text(200) }).safeParse(req.body ?? {});
  if (!parsed.success) return badBody(res, parsed.error);
  const ctx = tenantContext(req);
  res.status(202).json(await printTraveler(tenantDb(req), ctx.org.id, sessionUser(req)?.id ?? null, req.params.id!, { base: baseOf(req), slug: ctx.org.slug, printer: parsed.data.printer }));
}));

jobsRouter.get("/floor/queue", asyncHandler(async (req, res) => {
  const centre = typeof req.query.work_centre === "string" ? req.query.work_centre : null;
  const f = { work_centre: centre, include_waiting: req.query.waiting === "1" };
  const worker = typeof req.query.worker_id === "string" && req.query.worker_id ? req.query.worker_id : null;
  const mine = worker || req.query.mine === "1";
  const db = tenantDb(req);
  const org = tenantContext(req).org.id;
  const q = mine ? await queueFor(db, org, await actor(req, worker), f) : await floorQueue(db, f);
  await nameWorking(org, q.items.map((i) => i.operation));
  res.json({ ...q, items: await withStops(db, org, q.items, (i) => i.job_id) });
}));

jobsRouter.get("/floor/running", asyncHandler(async (req, res) => {
  res.json({ running: await runningSteps(tenantDb(req)) });
}));

jobsRouter.get("/floor/rules", asyncHandler(async (req, res) => {
  res.json({ ...(await floorPolicy(tenantDb(req))), workers: await keepsWorkers(tenantContext(req).org.id) });
}));

// AI-ACTION: builds:set-floor-rules
jobsRouter.patch("/floor/rules", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:set-floor-rules"))) return;
  const parsed = RulesBody.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await saveFloorPolicy(tenantDb(req), parsed.data));
}));

// UI-SCREEN: /estimates/<id> saves this setting through builds:set-estimate-markup, using the same body.
// AI-REACH: action builds:set-estimate-markup
jobsRouter.patch("/floor/estimate-markup", asyncHandler(async (req, res) => {
  if (!(await requireCapability(req, res, "builds:set-estimate-markup"))) return;
  const parsed = EstimateMarkup.safeParse(req.body);
  if (!parsed.success) return badBody(res, parsed.error);
  res.json(await saveEstimateMarkup(tenantDb(req), parsed.data));
}));
