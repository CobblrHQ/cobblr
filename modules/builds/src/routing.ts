import { costOfTime } from "./cost-rates.js";
// A routing made for one record in another module (a shop job): a build of its
// own with the steps that record planned, one planned run of it, and what the
// floor logged against it since. The other module never touches these tables;
// it asks through builds:plan-routing and builds:routing-actuals.

import { sql, type Kysely } from "kysely";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import type { BuildsDB } from "./db.js";
import { rollupOperation } from "./execution.js";
import { comparePlans, refsByName, type AskedPlan, type OwnPlan } from "./own-plan.js";
import { releaseDue } from "./release-changes.js";

export const PlanRouting = z.object({
  name: z.string().trim().min(1).max(200),
  qty: z.number().finite().positive().max(1e9),
  due_date: z.string().date().nullable().optional(),
  source_kind: z.string().trim().min(1).max(100),
  source_id: z.string().trim().min(1).max(200),
  /** The record the routing is kept under, when that is not the record it is made for (an estimate's job, made for an order). */
  made_for_kind: z.string().trim().min(1).max(100).optional(),
  made_for_id: z.string().trim().min(1).max(200).optional(),
  /** The number the floor shows for this job, when the caller has one people already use. */
  job_no: z.string().trim().min(1).max(40).nullable().optional(),
  customer_id: z.string().max(200).nullable().optional(),
  customer_name: z.string().max(300).nullable().optional(),
  customer_po: z.string().max(200).nullable().optional(),
  notes: z.string().max(10_000).nullable().optional(),
  output_part_id: z.string().uuid().nullable().optional(),
  steps: z.array(z.object({
    /** The caller's own key for the step, given back by routing-actuals. */
    ref: z.string().trim().min(1).max(100),
    name: z.string().trim().min(1).max(200),
    description: z.string().max(4000).nullable().optional(),
    /** Minutes for the whole run, setup included. */
    minutes: z.number().finite().nonnegative(),
    /** The caller's plan for the step, kept with it. */
    plan: z.record(z.unknown()).optional(),
  })).max(100),
  materials: z.array(z.object({ part_id: z.string().uuid(), quantity: z.number().finite().positive(), notes: z.string().max(500).nullable().optional() })).max(100).default([]),
});

type Refused = { ok: false; error: string };

/** The build and planned run made for a record; the same ones when asked again. */
export async function planRouting(db: Kysely<BuildsDB>, orgId: string, userId: string | null, raw: unknown): Promise<Refused | { ok: true; buildId: string; plannedId: string; reused: boolean }> {
  const parsed = PlanRouting.safeParse(raw);
  if (!parsed.success) return { ok: false, error: `Cannot plan that routing: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}` };
  const a = parsed.data;
  if (a.output_part_id && !(await platform().entities.lookup(orgId, "inventory:part", a.output_part_id))) return { ok: false, error: "The part this makes is not in stock records any more." };
  for (const m of a.materials) if (!(await platform().entities.lookup(orgId, "inventory:part", m.part_id))) return { ok: false, error: "A material of this routing is not in stock records any more." };
  if (a.output_part_id) await releaseDue(db, orgId);
  const made = await platform().activity.transaction(orgId, db, async (trx, log) => {
    // Pressed twice, one routing: the second waits here and finds the first's.
    const forKind = a.made_for_kind ?? a.source_kind;
    const forId = a.made_for_id ?? a.source_id;
    await sql`select pg_advisory_xact_lock(hashtextextended(${`builds:routing:${forKind}:${forId}`}, 0))`.execute(trx);
    const old = await plannedMadeFor(trx, forKind, forId);
    if (old) return { buildId: old.build_id, plannedId: old.id, reused: true, madeBuild: false };
    if (a.output_part_id) {
      const kept = await trx.selectFrom("builds_item_revisions").select(["id", "part_name", "rev", "status"]).where("part_id", "=", a.output_part_id).where("status", "in", ["released", "obsolete"]).execute();
      if (kept.length) {
        // The steps asked for priced the work. The job itself is made to the revision in use, and its recipe stays as it was approved.
        const now = kept.find((r) => r.status === "released");
        if (!now) return { refused: `No revision of ${kept[0]!.part_name} is in use, so nothing may be made to it yet.` };
        const recipe = await trx.selectFrom("builds_builds").select("id").where("item_revision_id", "=", now.id).orderBy("updated_at", "desc").orderBy("id").executeTakeFirst();
        if (!recipe) return { refused: `Revision ${now.rev} of ${now.part_name} has no recipe. Ask for a change to it and add one.` };
        const asked: AskedPlan = {
          made_for: { kind: forKind, id: forId }, ...(a.job_no ? { job_no: a.job_no } : {}),
          ...(a.customer_name || a.customer_id ? { customer: { id: a.customer_id ?? null, name: a.customer_name ?? null } } : {}), ...(a.customer_po ? { customer_po: a.customer_po } : {}),
          steps: a.steps.map((s) => ({ ref: s.ref, name: s.name, minutes: s.minutes, work_centre: typeof s.plan?.work_centre === "string" ? s.plan.work_centre : null })),
        };
        const plan = await trx.insertInto("builds_planned").values({
          build_id: recipe.id, qty: String(a.qty), due_date: a.due_date ?? null, source_kind: a.source_kind, source_id: a.source_id, resource_label: null, notes: a.notes ?? null, asked_plan: sql`${JSON.stringify(asked)}::jsonb`,
        }).returning("id").executeTakeFirstOrThrow();
        return { buildId: recipe.id, plannedId: plan.id, reused: false, madeBuild: false };
      }
    }
    const build = await trx.insertInto("builds_builds").values({
      name: a.name,
      description: null,
      output_part_id: a.output_part_id ?? null,
      notes: a.notes ?? null,
      // Says this recipe belongs to one record, so "make this part" never picks it up as the part's own recipe.
      metadata: sql`${JSON.stringify({ made_for: { kind: forKind, id: forId }, ...(a.job_no ? { job_no: a.job_no } : {}), ...(a.customer_name || a.customer_id ? { customer: { id: a.customer_id ?? null, name: a.customer_name ?? null } } : {}), ...(a.customer_po ? { customer_po: a.customer_po } : {}) })}::jsonb`,
    }).returning(["id", "name"]).executeTakeFirstOrThrow();
    await log({ orgId, userId, action: "build_created", ref: { module: "builds", entityType: "build", entityId: build.id }, diff: { name: build.name } });
    if (a.steps.length) {
      await trx.insertInto("builds_operations").values(a.steps.map((s, i) => ({
        build_id: build.id,
        seq: i + 1,
        name: s.name,
        description: s.description ?? null,
        // The schedule reads minutes for one and multiplies, so a run's setup is spread over its pieces.
        est_minutes: String(s.minutes / a.qty),
        resource_module: null, resource_type: null, resource_id: null, notes: null,
        metadata: sql`${JSON.stringify({ ref: s.ref, plan: s.plan ?? {} })}::jsonb`,
      }))).execute();
    }
    if (a.materials.length) {
      await trx.insertInto("builds_components").values(a.materials.map((m) => ({ build_id: build.id, part_id: m.part_id, sub_assembly_build_id: null, quantity: String(m.quantity), notes: m.notes ?? null }))).execute();
    }
    const plan = await trx.insertInto("builds_planned").values({
      build_id: build.id, qty: String(a.qty), due_date: a.due_date ?? null, source_kind: a.source_kind, source_id: a.source_id, resource_label: null, notes: null,
    }).returning("id").executeTakeFirstOrThrow();
    return { buildId: build.id, plannedId: plan.id, reused: false, madeBuild: true };
  });
  if (made.refused !== undefined) return { ok: false, error: made.refused };
  if (!made.reused) {
    // event-loss-ok: The recipe, schedule and counts are stored and execution reads them directly; this optional planning notice does not move stock or record time.
    if (made.madeBuild) await platform().events.emit("builds.build.created", { orgId, buildId: made.buildId });
    // event-loss-ok: The recipe, schedule and counts are stored and execution reads them directly; this optional planning notice does not move stock or record time.
    await platform().events.emit("builds.planned.created", { orgId, plannedId: made.plannedId, buildId: made.buildId, sourceKind: a.source_kind, sourceId: a.source_id });
  }
  return { ok: true, buildId: made.buildId, plannedId: made.plannedId, reused: made.reused };
}

/** The live planned run of the routing made for a record (by what it is made_for), the oldest first. */
async function plannedMadeFor(db: Kysely<BuildsDB>, kind: string, id: string): Promise<{ id: string; build_id: string; status: string; qty: string; item_rev: string | null; asked_plan: AskedPlan | null } | undefined> {
  return db
    .selectFrom("builds_planned")
    .innerJoin("builds_builds", "builds_builds.id", "builds_planned.build_id")
    .select(["builds_planned.id as id", "builds_planned.build_id as build_id", "builds_planned.status as status", "builds_planned.qty as qty", "builds_planned.item_rev as item_rev", "builds_planned.asked_plan as asked_plan"])
    // Kept on the routing made for it, or on the run itself when that is made to a revision.
    .where(sql<boolean>`((builds_builds.metadata #>> '{made_for,kind}' = ${kind} and builds_builds.metadata #>> '{made_for,id}' = ${id})
      or (builds_planned.asked_plan #>> '{made_for,kind}' = ${kind} and builds_planned.asked_plan #>> '{made_for,id}' = ${id}))`)
    .where("builds_planned.assembly", "is", null)
    .where("builds_planned.status", "!=", "cancelled")
    .orderBy("builds_planned.created_at")
    .executeTakeFirst() as never;
}

export interface RoutingStepActual {
  costs?: { labour: number; burden: number } | null;
  /** The operation people worked: the job's own once it is on the floor, the recipe's step before that. */
  id: string;
  /** The caller's key for the step; null for one the plan did not have (a rework step). */
  ref: string | null;
  name: string;
  seq: number;
  status: string;
  work_centre: string | null;
  labor_minutes: number;
  machine_minutes: number;
  setup_minutes: number;
  good: number;
  scrap: number;
  rework: number;
}

export interface OperationRow {
  cost_rate?: import("./cost-rates.js").CostRate | null;
  id: string;
  /** Null: a step of the recipe. Else the job or the portion it belongs to. */
  planned_id: string | null;
  /** The step or operation it was copied from. */
  source_operation_id: string | null;
  seq: number;
  name: string;
  status: string;
  work_centre: string | null;
  metadata: unknown;
}

const refOf = (o: OperationRow): string | null => {
  const ref = (o.metadata as { ref?: unknown } | null)?.ref;
  return typeof ref === "string" ? ref : null;
};
const over = (s: string) => s === "done" || s === "skipped";

/** PURE. The steps a job went through, each with every operation worked for it: releasing a job copies the
 *  recipe's steps, and a split or a rework copies them again, so one step is worked on several rows. `cancelled`
 *  names the jobs that were: what they took counts, what they still had to do does not. */
export function stepsWorked(rows: readonly OperationRow[], cancelled: ReadonlySet<string> = new Set()): Array<{ step: OperationRow; ref: string | null; status: string; members: OperationRow[] }> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const recipe = rows.filter((r) => !r.planned_id);
  const cameFrom = (o: OperationRow): OperationRow => {
    let at = o;
    for (let hops = 0; at.source_operation_id && hops < rows.length; hops++) {
      const up = byId.get(at.source_operation_id);
      if (!up) break;
      at = up;
    }
    // A release that named its own operations copied nothing: a step of the same name is the same step.
    return at.planned_id ? recipe.find((r) => refOf(r) && r.name.trim().toLowerCase() === at.name.trim().toLowerCase()) ?? at : at;
  };
  const groups = new Map<string, { root: OperationRow; members: OperationRow[] }>();
  for (const r of [...recipe, ...rows.filter((x) => x.planned_id)]) {
    const root = cameFrom(r);
    const g = groups.get(root.id) ?? { root, members: [] };
    g.members.push(r);
    groups.set(root.id, g);
  }
  return [...groups.values()].map(({ root, members }) => {
    const worked = members.filter((m) => m.planned_id);
    const live = worked.filter((m) => !cancelled.has(m.planned_id!));
    const open = live.filter((m) => !over(m.status));
    const status = !live.length ? root.status
      : !open.length ? (live.every((m) => m.status === "skipped") ? "skipped" : "done")
      : ["doing", "blocked", "paused", "ready"].find((s) => open.some((m) => m.status === s)) ?? open[0]!.status;
    return { step: worked[0] ?? root, ref: refOf(root), status, members: worked.length ? worked : members };
  });
}

export interface RoutingActuals {
  build_id: string;
  planned_id: string;
  planned_status: string;
  /** On the floor as a job; until then it waits for somebody to release it. */
  released: boolean;
  steps: RoutingStepActual[];
  /** Stock the runs used, what a reversed run put back taken off. */
  materials: Array<{ part_id: string; quantity: number }>;
  /** Set when the job is made to a revision: the steps it was estimated at beside the revision's. */
  own_plan: OwnPlan | null;
}

/** What was logged against the routing made for a record; null when there is none. */
export async function routingActuals(db: Kysely<BuildsDB>, sourceKind: string, sourceId: string): Promise<RoutingActuals | null> {
  const plan = await plannedMadeFor(db, sourceKind, sourceId);
  if (!plan) return null;
  const [allRows, allTimes, allCounts, runs, plans] = await Promise.all([
    db.selectFrom("builds_operations").select(["id", "planned_id", "source_operation_id", "name", "seq", "status", "work_centre", "metadata", "cost_rate", "est_minutes", "setup_minutes"]).where("build_id", "=", plan.build_id).orderBy("seq").orderBy("created_at").execute(),
    db.selectFrom("builds_op_time").select(["operation_id", "kind", "minutes"]).where("build_id", "=", plan.build_id).execute(),
    // A report that was taken back never happened.
    db.selectFrom("builds_op_qty").select(["operation_id", "kind", "quantity"]).where("build_id", "=", plan.build_id).where("voided_at", "is", null).execute(),
    db.selectFrom("builds_runs").select(["qty_built", "consumed", "planned_id"]).where("build_id", "=", plan.build_id).execute(),
    db.selectFrom("builds_planned").select(["id", "parent_id", "status", "released_at"]).where("build_id", "=", plan.build_id).execute(),
  ]);
  const released = plans.some((p) => p.id === plan.id && p.released_at);
  const family = new Set([plan.id]);
  for (let more = true; more;) {
    more = false;
    for (const p of plans) if (p.parent_id && family.has(p.parent_id) && !family.has(p.id)) { family.add(p.id); more = true; }
  }
  // A revision's recipe is shared by every job made to it. The estimate's steps are found in it by name, and until
  // this job is on the floor nothing logged there is its own.
  const asked = plan.asked_plan;
  const recipe = allRows.filter((r) => !r.planned_id);
  const refs = asked ? refsByName(asked, recipe) : null;
  const rows = refs ? allRows.map((r) => (r.planned_id ? r : { ...r, status: "todo", metadata: refs.has(r.id) ? { ref: refs.get(r.id) } : {} })) : allRows;
  const theirs = !!asked && !released;
  const times = theirs ? [] : allTimes, counts = theirs ? [] : allCounts;
  const ownRows = released || asked ? rows.filter((row) => !row.planned_id || family.has(row.planned_id)) : rows;
  const steps = stepsWorked(ownRows, new Set(plans.filter((p) => p.status === "cancelled").map((p) => p.id)))
    // On the floor, a recipe step no operation came from is not part of the job, even if somebody logged on the recipe.
    .filter((g) => !released || g.members.some((m) => m.planned_id));
  return {
    build_id: plan.build_id,
    planned_id: plan.id,
    planned_status: plan.status,
    released,
    steps: steps.map(({ step, ref, status, members }, i) => {
      const mine = new Set(members.map((m) => m.id));
      const r = rollupOperation(times.filter((t) => mine.has(t.operation_id ?? "")).map((t) => ({ kind: t.kind, minutes: Number(t.minutes) })), counts.filter((c) => mine.has(c.operation_id ?? "")).map((c) => ({ kind: c.kind, quantity: Number(c.quantity) })));
      let labour = 0, burden = 0;
      const missing = members.some((m) => !m.cost_rate);
      for (const m of members) {
        if (!m.cost_rate) continue;
        const own = rollupOperation(times.filter((t) => t.operation_id === m.id).map((t) => ({ kind: t.kind, minutes: Number(t.minutes) })), []);
        const c = costOfTime(m.cost_rate, own.time_by_kind);
        labour += c.labour; burden += c.burden;
      }
      return { ...(released ? { costs: missing ? null : { labour, burden } } : {}), id: step.id, ref, name: step.name, seq: i + 1, status, work_centre: step.work_centre, labor_minutes: r.time_by_kind.labor, machine_minutes: r.time_by_kind.machine, setup_minutes: r.time_by_kind.setup, good: r.good_qty, scrap: r.scrap_qty, rework: r.rework_qty };
    }),
    materials: usedByRuns(runs.filter((run) => (!released && !asked) || !!run.planned_id && family.has(run.planned_id))),
    own_plan: asked && plan.item_rev ? comparePlans(asked, plan.item_rev, recipe, Number(plan.qty)) : null,
  };
}

/** PURE. The parts a set of runs used, summed. A reversed run (a negative count) gives back what it names. */
export function usedByRuns(runs: ReadonlyArray<{ qty_built: unknown; consumed: unknown }>): Array<{ part_id: string; quantity: number }> {
  const used = new Map<string, number>();
  for (const run of runs) {
    const sign = Number(run.qty_built) < 0 ? -1 : 1;
    for (const c of Array.isArray(run.consumed) ? (run.consumed as Array<{ part_id?: unknown; quantity?: unknown }>) : []) {
      if (typeof c.part_id !== "string") continue;
      used.set(c.part_id, (used.get(c.part_id) ?? 0) + sign * Math.abs(Number(c.quantity) || 0));
    }
  }
  return [...used].filter(([, q]) => q > 0).map(([part_id, quantity]) => ({ part_id, quantity }));
}
