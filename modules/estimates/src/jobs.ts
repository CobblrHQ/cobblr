import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// A job: what people on the floor and in the office call the work. It keeps
// the estimate's plan; Builds runs the routing underneath, and at the end the
// two are set side by side.

import type { Kysely, Selectable } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import { dayText, jsonb, nextNumber, type EstimatesDB, type JobsTable } from "./db.js";
import { ask, type Who } from "./doors.js";
import { getEstimate, numbersOf } from "./estimates.js";
import { compareJob, EMPTY_PLAN, jobPlan, type Comparison, type JobPlan, type StepActual } from "./comparison.js";
import { gone, Refusal } from "./refusal.js";
import type { JobInput, JobUpdate, Rates } from "./schema.js";
import type { z } from "zod";
import { ratesFrom } from "./pricing.js";
import { workCentres } from "./work-centres.js";

type Db = Kysely<EstimatesDB>;
export type JobRow = Selectable<JobsTable>;
export const JOB_KIND = "estimates:job";

export async function getJob(db: Db, id: string): Promise<JobRow> {
  const row = await db.selectFrom("estimates_jobs").selectAll().select(dayText("due_date")).where("id", "=", id).executeTakeFirst();
  if (!row) throw gone("job");
  return row;
}

export interface JobMade { job: JobRow; reused: boolean; routing: RoutingAnswer }
export type RoutingAnswer = { ok: true } | { ok: false; code: string; message: string; module?: string };

/** Make a job: from an accepted estimate, or by hand for work nobody estimated. */
export async function createJob(db: Db, who: Who, input: JobInput): Promise<JobMade> {
  const e = input.estimate_id ? await getEstimate(db, input.estimate_id) : null;
  if (!e && !input.part_name) throw new Refusal("no_part", "Say what the job makes, or which estimate it is for.", 400);
  if (e && e.status !== "accepted") throw new Refusal("not_accepted", `${e.number} has not been accepted yet.`);
  if (e?.order_id) {
    const order = await platform().entities.lookup(who.orgId, "sales:order", e.order_id);
    if (!["confirmed", "fulfilled", "shipped", "closed"].includes(String(order?.fields?.status))) throw new Refusal("order_not_confirmed", "Sales has not confirmed this order. Accept the estimate again before making its job.");
  }
  const qty = input.qty ?? (e ? Number(e.accepted_qty) : 0);
  if (!(qty > 0)) throw new Refusal("no_quantity", "Say how many the job makes.", 400);
  const lineId = input.order_line_id ?? e?.order_line_id ?? null;
  const same = () => lineId
    ? db.selectFrom("estimates_jobs").select("id").where("order_line_id", "=", lineId).where("status", "!=", "cancelled").executeTakeFirst()
    : e ? db.selectFrom("estimates_jobs").select("id").where("estimate_id", "=", e.id).where("status", "!=", "cancelled").executeTakeFirst() : Promise.resolve(undefined);
  const plan: JobPlan = e ? jobPlan(numbersOf(e), qty, ratesFrom(await workCentres(db, { who }))) : EMPTY_PLAN;
  const currency = e?.currency ?? (await platform().money.currency(who.orgId));
  // Pressed twice, or by two people: the second finds the first's job.
  const made = await platform().exclusive.serial(`estimates:job:${who.orgId}:${lineId ?? e?.id ?? "by-hand"}`, async () => {
    const old = await same();
    if (old) return { id: old.id, reused: true };
    const id = await platform().activity.transaction(who.orgId, db, async (trx, log) => {
      const row = await trx.insertInto("estimates_jobs").values({
        number: await nextNumber(trx, "job"), estimate_id: e?.id ?? null, order_id: input.order_id ?? e?.order_id ?? null, order_line_id: lineId,
        customer_id: input.customer_id ?? e?.customer_id ?? null, customer_name: input.customer_name ?? e?.customer_name ?? null, customer_po: input.customer_po ?? e?.customer_po ?? null,
        part_id: input.part_id ?? e?.part_id ?? null, part_name: input.part_name ?? e!.part_name, part_number: input.part_number ?? e?.part_number ?? null,
        customer_part: input.customer_part ?? e?.customer_part ?? false, qty, due_date: input.due_date ?? null, currency, plan: jsonb(plan), notes: input.notes ?? e?.notes ?? null,
        build_id: null, planned_id: null, closed_at: null,
      }).returning(["id", "number", "part_name"]).executeTakeFirstOrThrow();
      await log({ orgId: who.orgId, userId: who.userId, action: "job_created", ref: { module: "estimates", entityType: "job", entityId: row.id }, diff: { name: row.part_name, number: row.number, qty } });
      return row.id;
    });
    return { id, reused: false };
  });
  const routing = await planRun(db, who, made.id);
  const job = await getJob(db, made.id);
  // event-loss-ok: The quote or job is stored and floor work uses its explicit actions; this optional notice does not accept a quote or record output.
  if (!made.reused) await platform().events.emit("estimates.job.created", { orgId: who.orgId, jobId: job.id, number: job.number, estimateId: job.estimate_id, orderId: job.order_id, orderLineId: job.order_line_id, buildId: job.build_id, plannedId: job.planned_id, qty });
  return { job, reused: made.reused, routing };
}

/** Put the job's routing into Builds. With Builds off the job stands without one, and says how to get it. */
export async function planRun(db: Db, who: Who, jobId: string): Promise<RoutingAnswer> {
  const job = await getJob(db, jobId);
  if (job.build_id) return { ok: true };
  if (job.status !== "open") throw new Refusal("not_open", `${job.number} is ${job.status}.`);
  const qty = Number(job.qty);
  const centres = new Map((await workCentres(db, { who })).map((c) => [c.id, c.name]));
  const r = await ask(who, "builds:plan-routing", {
    // The run is made FOR the order when there is one, so Sales finds it from the order (its holds, its certificate);
    // the estimate's job stays the record it is kept under (made_for). One number: the floor shows this job's.
    name: job.part_name, qty, due_date: job.due_date, job_no: job.number,
    source_kind: job.order_id ? "sales:order" : JOB_KIND, source_id: job.order_id ?? job.id, made_for_kind: JOB_KIND, made_for_id: job.id,
    customer_id: job.customer_id, customer_name: job.customer_name, customer_po: job.customer_po,
    ...(job.part_id && !job.customer_part ? { output_part_id: job.part_id } : {}),
    steps: job.plan.steps.map((s) => ({ ref: s.id, name: s.name, description: s.description ?? null, minutes: s.planned_setup + s.planned_run, plan: { work_centre_id: s.work_centre_id, work_centre: centres.get(s.work_centre_id ?? "") ?? null, basis: s.basis, setup_minutes: s.planned_setup, run_minutes: s.planned_run, loads: s.loads, pieces_per_load: s.pieces_per_load, rates: s.rates } })),
    materials: job.plan.materials.filter((m) => m.part_id && m.quantity > 0).map((m) => ({ part_id: m.part_id, quantity: m.quantity / qty })),
  });
  if (!r.ok || typeof r.buildId !== "string") return { ok: false, code: r.code ?? "refused", message: r.error ?? "The routing could not be planned.", ...(typeof r.module === "string" ? { module: r.module } : {}) };
  await db.updateTable("estimates_jobs").set({ build_id: r.buildId, planned_id: typeof r.plannedId === "string" ? r.plannedId : null, updated_at: new Date() }).where("id", "=", jobId).execute();
  return { ok: true };
}

interface Routing { build_id: string; own_plan?: OwnPlan | null; steps: Array<StepActual & { id: string; name: string; seq: number }>; materials: Array<{ part_id: string; quantity: number }>; planned_id: string; planned_status: string; released: boolean; stopped?: RunStop | null; who_may_release?: string }

/** The steps this was estimated at beside the revision's it is made to, as Builds answers them. */
export interface PlanLine { name: string; minutes: number | null; work_centre: string | null }
export interface OwnPlan { rev: string; differs: boolean; planned: PlanLine[]; recipe: PlanLine[] }

/** What stops the run, in the words Builds gave. */
export interface RunStop { sentence: string; on: { title: string; url: string | null } | null; url: string | null }
/** The run under a job, as its page shows it. */
export interface JobRun { build_id: string; own_plan: OwnPlan | null; planned_id: string; status: string; released: boolean; stopped: RunStop | null; who_may_release: string | null }

/** How far the work of an open job is, past what this module keeps: null where nobody can say. */
export type JobStage = "on the floor" | "made" | "shipped";
/** Asked of the floor's job and the order it is for, a page of jobs in one read. */
export async function stagesOf(orgId: string, jobs: ReadonlyArray<{ status: string; planned_id: string | null; order_id: string | null }>): Promise<Array<JobStage | null>> {
  const open = jobs.filter((j) => j.status === "open");
  const refs = open.flatMap((j) => [...(j.planned_id ? [{ kind: "builds:job", id: j.planned_id }] : []), ...(j.order_id ? [{ kind: "sales:order", id: j.order_id }] : [])]);
  if (!refs.length) return jobs.map(() => null);
  const status = new Map((await platform().entities.lookupMany(orgId, refs)).map((e) => [e.id, String(e.fields?.status ?? "")]));
  return jobs.map((j) => {
    if (j.status !== "open") return null;
    const run = j.planned_id ? status.get(j.planned_id) : undefined;
    const order = j.order_id ? status.get(j.order_id) : undefined;
    // An order carries more than one job: it says this one went out only when this one is made, or was never on the floor.
    if ((order === "shipped" || order === "closed") && (run === "done" || run === undefined)) return "shipped";
    return run === "done" ? "made" : run === "planned" ? "on the floor" : null;
  });
}

async function routingOf(who: Who, job: JobRow): Promise<Routing | null> {
  if (!job.build_id) return null;
  const r = await ask(who, "builds:routing-actuals", { source_kind: JOB_KIND, source_id: job.id });
  return r.ok ? ((r.routing as Routing | null | undefined) ?? null) : null;
}

/** Estimated against actual as it stands: kept figures for a closed job, the floor's own for an open one. */
export async function jobProgress(db: Db, who: Who, job: JobRow): Promise<{ comparison: Comparison; steps_done: number; steps: number; run: JobRun | null; stage: JobStage | null }> {
  const routing = await routingOf(who, job);
  const comparison = job.status === "closed" && job.comparison ? job.comparison : compareWith(job, routing, [], await ratesByName(db, who, job.created_at));
  return { comparison, steps_done: routing?.steps.filter((s) => s.status === "done" || s.status === "skipped").length ?? 0, steps: routing?.steps.length ?? job.plan.steps.length,
    run: routing ? { build_id: routing.build_id, own_plan: routing.own_plan ?? null, planned_id: routing.planned_id, status: routing.planned_status, released: routing.released, stopped: routing.stopped ?? null, who_may_release: routing.who_may_release ?? null } : null,
    stage: (await stagesOf(who.orgId, [job]))[0] ?? null };
}

/** A work centre's rates by the name the floor knows it by. */
async function ratesByName(db: Db, who: Who, at: Date): Promise<(name: string) => Rates | null> {
  const by = new Map((await workCentres(db, { who, on: await platform().accounts.dayFor(who.userId, { now: new Date(at) }) })).filter((c) => !c.rate_missing).map((c) => [c.name.trim().toLowerCase(), { labour_rate: c.labour_rate, machine_rate: c.machine_rate, setup_rate: c.setup_rate }]));
  return (name) => by.get(name.trim().toLowerCase()) ?? null;
}

function compareWith(job: JobRow, routing: Routing | null, typed: ReadonlyArray<{ id: string; quantity: number }>, ratesAt: (name: string) => Rates | null): Comparison {
  const used = new Map<string, number>();
  for (const m of job.plan.materials) {
    const drawn = m.part_id ? routing?.materials.find((x) => x.part_id === m.part_id) : undefined;
    // Two lines of one stocked part: what was drawn cannot be told apart, so it is left to be typed.
    if (drawn && job.plan.materials.filter((x) => x.part_id === m.part_id).length === 1) used.set(m.id, drawn.quantity);
  }
  for (const t of typed) used.set(t.id, t.quantity);
  return compareJob(job.plan, routing?.steps ?? [], used, ratesAt);
}

/** Close a job and keep what it took. The run underneath leaves the schedule with it. */
export async function closeJob(db: Db, who: Who, id: string, input: { materials: Array<{ id: string; quantity: number }> }): Promise<JobRow> {
  const job = await getJob(db, id);
  if (job.status === "closed") return job;
  if (job.status !== "open") throw new Refusal("not_open", `${job.number} was cancelled.`);
  const strange = input.materials.find((m) => !job.plan.materials.some((x) => x.id === m.id));
  if (strange) throw new Refusal("not_on_the_job", "That material is not on this job.", 400);
  let routing: Routing | null = null;
  if (job.build_id) {
    const r = await ask(who, "builds:routing-actuals", { source_kind: JOB_KIND, source_id: job.id });
    // Closing without the floor's times would keep "nothing logged" for good.
    if (!r.ok || !r.routing) throw new Refusal(r.code ?? "refused", `The times logged on ${job.number} could not be read, so it stays open: ${r.error ?? "Builds did not answer."}`);
  }
  const ratesAt = await ratesByName(db, who, job.created_at);
  await setRun(who, job, "done");
  if (job.build_id) {
    const r = await ask(who, "builds:routing-actuals", { source_kind: JOB_KIND, source_id: job.id });
    if (!r.ok || !r.routing) throw new Refusal(r.code ?? "refused", "The final floor figures could not be read, so this job stays open. Try closing it again.");
    routing = r.routing as Routing;
  }
  const c = compareWith(job, routing, input.materials, ratesAt);
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    const now = await trx.updateTable("estimates_jobs").set({ status: "closed", comparison: jsonb(c), closed_at: new Date(), updated_at: new Date() }).where("id", "=", id).where("status", "=", "open").returning("id").executeTakeFirst();
    if (!now) return;
    await log({ orgId: who.orgId, userId: who.userId, action: "job_closed", ref: { module: "estimates", entityType: "job", entityId: id }, diff: { number: job.number, good: c.good, scrap: c.scrap } });
    await keepEvent(trx, `estimates:job:${id}`, "estimates.job.closed", {
    orgId: who.orgId, jobId: id, number: job.number, estimateId: job.estimate_id, orderId: job.order_id, orderLineId: job.order_line_id, customerId: job.customer_id, customerPart: job.customer_part,
    qty: Number(job.qty), good: c.good, scrap: c.scrap, currency: job.currency, price: job.plan.price,
    estimatedCost: c.estimated_cost, comparedEstimate: c.compared.estimated, actualCost: c.compared.actual, complete: c.complete,
  });
  });
  await deliverKeptEvents(who.orgId, db, [`estimates:job:${id}`]);
  return getJob(db, id);
}

/** A run made to a revision moves with it, so the build it is on now is asked for and not remembered. */
async function changeRun(who: Who, job: JobRow, change: Record<string, unknown>) {
  return ask(who, "builds:change-plan", { plan: job.planned_id, ...change }, { kind: "builds:build", id: (await routingOf(who, job))?.build_id ?? job.build_id! });
}

async function setRun(who: Who, job: JobRow, status: "planned" | "done" | "cancelled"): Promise<void> {
  if (!job.build_id) return;
  if (!job.planned_id) throw new Refusal("no_floor_job", "The floor job could not be identified, so this job stays as it was. Repair its routing first.");
  const r = await changeRun(who, job, { status });
  if (!r.ok) throw new Refusal(r.code ?? "refused", r.error ?? "The floor could not change, so the job stays as it was.");
}

export async function reopenJob(db: Db, who: Who, id: string): Promise<JobRow> {
  const job = await getJob(db, id);
  if (job.status === "open") return job;
  if (job.status !== "closed") throw new Refusal("not_closed", `${job.number} was cancelled. Make a new job instead.`);
  await setRun(who, job, "planned");
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    await trx.updateTable("estimates_jobs").set({ status: "open", comparison: null, closed_at: null, updated_at: new Date() }).where("id", "=", id).where("status", "=", "closed").execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "job_reopened", ref: { module: "estimates", entityType: "job", entityId: id }, diff: { number: job.number } });
    await keepEvent(trx, `estimates:job:${id}`, "estimates.job.reopened", { orgId: who.orgId, jobId: id, number: job.number });
  });
  await deliverKeptEvents(who.orgId, db, [`estimates:job:${id}`]);
  return getJob(db, id);
}

export async function cancelJob(db: Db, who: Who, id: string): Promise<JobRow> {
  const job = await getJob(db, id);
  if (job.status === "cancelled") return job;
  if (job.status !== "open") throw new Refusal("not_open", `${job.number} is closed. Reopen it first.`);
  await setRun(who, job, "cancelled");
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    await trx.updateTable("estimates_jobs").set({ status: "cancelled", updated_at: new Date() }).where("id", "=", id).where("status", "=", "open").execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "job_cancelled", ref: { module: "estimates", entityType: "job", entityId: id }, diff: { number: job.number } });
  });
  // event-loss-ok: The quote or job is stored and floor work uses its explicit actions; this optional notice does not accept a quote or record output.
  await platform().events.emit("estimates.job.cancelled", { orgId: who.orgId, jobId: id, number: job.number });
  return getJob(db, id);
}

export async function updateJob(db: Db, who: Who, id: string, patch: z.infer<typeof JobUpdate>): Promise<JobRow> {
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    const before = await trx.selectFrom("estimates_jobs").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
    if (!before) throw gone("job");
    await trx.updateTable("estimates_jobs").set(withMetadataMerged({ ...patch, updated_at: new Date() }) as never).where("id", "=", id).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "job_updated", ref: { module: "estimates", entityType: "job", entityId: id }, diff: patch as Record<string, unknown>, before });
  });
  const job = await getJob(db, id);
  if (patch.due_date !== undefined && job.build_id && job.planned_id && job.status === "open") await changeRun(who, job, { due_date: job.due_date ?? "" });
  return job;
}

export async function deleteJob(db: Db, who: Who, id: string): Promise<void> {
  const job = await getJob(db, id);
  if (job.status === "open" && job.build_id) throw new Refusal("still_open", `${job.number} is still on the schedule. Cancel it first.`);
  await platform().activity.transaction(who.orgId, db, async (trx, log) => {
    await trx.deleteFrom("estimates_jobs").where("id", "=", id).execute();
    await log({ orgId: who.orgId, userId: who.userId, action: "job_deleted", ref: { module: "estimates", entityType: "job", entityId: id }, diff: { name: job.part_name, number: job.number } });
  });
}
