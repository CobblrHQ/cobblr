import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
import { textHas } from "@cobblr/platform-contract/search-text";
import { refuseUnlessInUse } from "./revisions.js";
import { workerSessionMatches } from "@cobblr/platform-contract/worker-session";
// Jobs on the shop floor: a planned build that was released. One body for
// every change, shared by the routes (api/jobs.ts) and the actions
// (api/job-actions.ts).
//
// Every change runs in one transaction under one lock, the lock of the job the
// whole family was split from, because a report here changes what the next
// operation has to work on and a finished portion can finish the job it left.
// Each change writes its row in builds_job_events in the same transaction; the
// wireable events go out after it commits.

import { ActionRefusal, countOf, platform, textSearchWhere, type BlockRef } from "@cobblr/platform-contract";
import { pagedAnswer, TOTAL_COLUMN } from "@cobblr/platform-contract/list-page";
import { sql, type Kysely, type Transaction } from "kysely";
import type { BuildsDB } from "./db.js";
import { assertMayGo, stopsOn, type JobStop } from "./on-hold.js";
import { comparePlans, type AskedPlan, type OwnPlan, type RecipeStep } from "./own-plan.js";
import { releaseDue } from "./release-changes.js";
import { DEFAULT_POLICY, flowOf, madeBy, minutesLeft, pastScrapLimit, round3, settleStatus, type FloorPolicy, type FlowOp, type JobOpStatus, type OpFlow } from "./job-flow.js";

import { freezeJobRates, freezeJobRatesForAddedStep } from "./cost-rates.js";
import { tellJobCosts } from "./job-cost.js";

type Db = Kysely<BuildsDB>;
type Trx = Transaction<BuildsDB>;

const num = (v: unknown): number => Number(v) || 0;

/** Who did it: the signed-in person, and the worker named at a shared screen. */
export interface Who {
  userId: string | null;
  workerId?: string | null;
  workerName?: string | null;
}

export interface JobOperation {
  id: string;
  seq: number;
  name: string;
  description: string | null;
  status: JobOpStatus;
  state_reason: string | null;
  blocked_by: string | null;
  state_since: string | null;
  work_centre: string | null;
  required_skill: string | null;
  resource_module: string | null;
  resource_type: string | null;
  resource_id: string | null;
  setup_minutes: number;
  est_minutes: number;
  good: number;
  scrap: number;
  rework: number;
  split: number;
  arrived: number;
  available: number;
  reportable: number;
  remaining: number;
  minutes: number;
  minutes_left: number;
  working: Array<{ who: string; worker_id: string | null; worker_name: string | null; /** Who it is, a worker or somebody signed in, where the reader was told. */ name?: string | null; kind: string; started_at: string }>;
}

export interface Job {
  id: string;
  job_no: string;
  build_id: string;
  build_name: string;
  part: string;
  /** The revision it is made to, for a part kept by revision. */
  item_rev: string | null;
  qty: number;
  made: number;
  scrap: number;
  status: string;
  due_date: string | null;
  priority: number;
  customer: string | null;
  customer_po: string | null;
  spec: string | null;
  notes: string | null;
  /** The fields a bundle or a person adds to a job (custom fields). */
  metadata?: Record<string, unknown>;
  parent_id: string | null;
  source_kind: string | null;
  source_id: string | null;
  released_at: string | null;
  closed_at: string | null;
  short_reason: string | null;
  /** What stops it, on itself or on the record it is for. Left out where nobody asked. */
  stopped?: JobStop | null;
  operations: JobOperation[];
  portions: Array<{ id: string; job_no: string; qty: number; made: number; scrap: number; status: string }>;
}

interface Loaded {
  row: BuildsPlanned;
  buildName: string;
  ops: JobOperation[];
  flow: OpFlow[];
  policy: FloorPolicy;
  children: Array<{ id: string; job_no: string; qty: number; status: string; split_at_operation_id: string | null }>;
}
type BuildsPlanned = Awaited<ReturnType<typeof plannedRow>> & object;

async function plannedRow(db: Db, id: string) {
  return db.selectFrom("builds_planned").selectAll().select(sql<string>`to_char(cost_on, 'YYYY-MM-DD')`.as("cost_on")).where("id", "=", id).executeTakeFirst();
}

export async function floorPolicy(db: Db): Promise<FloorPolicy> {
  const r = await db.selectFrom("builds_floor_settings").selectAll().where("id", "=", 1).executeTakeFirst();
  if (!r) return DEFAULT_POLICY;
  return { allow_out_of_sequence: r.allow_out_of_sequence, over_report_pct: num(r.over_report_pct), scrap_limit_pct: r.scrap_limit_pct == null ? null : num(r.scrap_limit_pct) };
}

export async function saveFloorPolicy(db: Db, change: Partial<FloorPolicy>): Promise<FloorPolicy> {
  const next = { ...(await floorPolicy(db)), ...change };
  for (const [v, what] of [[next.over_report_pct, "The over-report allowance"], [next.scrap_limit_pct ?? 0, "The scrap limit"]] as const) {
    if (!(v >= 0 && v <= 100)) throw new ActionRefusal(`${what} is a percentage from 0 to 100.`);
  }
  const values = { allow_out_of_sequence: next.allow_out_of_sequence, over_report_pct: String(next.over_report_pct), scrap_limit_pct: next.scrap_limit_pct == null ? null : String(next.scrap_limit_pct), updated_at: new Date() };
  await db.insertInto("builds_floor_settings").values({ id: 1, ...values }).onConflict((c) => c.column("id").doUpdateSet(values)).execute();
  return next;
}

/** These jobs, with everything their operations need, in one round of queries. */
async function loadMany(db: Db, ids: readonly string[]): Promise<Map<string, Loaded>> {
  const out = new Map<string, Loaded>();
  if (!ids.length) return out;
  const rows = await db.selectFrom("builds_planned").innerJoin("builds_builds", "builds_builds.id", "builds_planned.build_id")
    .selectAll("builds_planned").select(sql<string>`to_char(builds_planned.cost_on, 'YYYY-MM-DD')`.as("cost_on")).select("builds_builds.name as build_name").where("builds_planned.id", "in", ids).where("released_at", "is not", null).execute();
  const [opRows, qtys, times, clocks, children, policy] = await Promise.all([
    db.selectFrom("builds_operations").selectAll().where("planned_id", "in", ids).orderBy("seq").orderBy("created_at").execute(),
    db.selectFrom("builds_op_qty").select(["operation_id", "kind"]).select(sql<string>`sum(quantity)`.as("n")).where("planned_id", "in", ids).where("voided_at", "is", null).groupBy(["operation_id", "kind"]).execute(),
    db.selectFrom("builds_op_time").select("operation_id").select(sql<string>`sum(minutes)`.as("n")).where("planned_id", "in", ids).groupBy("operation_id").execute(),
    db.selectFrom("builds_op_clocks").selectAll().where("planned_id", "in", ids).where("stopped_at", "is", null).orderBy("started_at").execute(),
    db.selectFrom("builds_planned").select(["id", "job_no", "qty", "status", "parent_id", "split_at_operation_id"]).where("parent_id", "in", ids).orderBy("created_at").orderBy("job_no").execute(),
    floorPolicy(db),
  ]);
  const counts = new Map(qtys.map((q) => [`${q.operation_id}:${q.kind}`, round3(num(q.n))]));
  const spentOn = new Map(times.map((t) => [t.operation_id, round3(num(t.n))]));
  for (const { build_name, ...row } of rows) {
    const mine = opRows.filter((o) => o.planned_id === row.id);
    const kids = children.filter((k) => k.parent_id === row.id).map((k) => ({ id: k.id, job_no: k.job_no ?? "", qty: num(k.qty), status: k.status, split_at_operation_id: k.split_at_operation_id }));
    const flowOps: FlowOp[] = mine.map((o) => ({
      id: o.id,
      status: o.status as JobOpStatus,
      good: counts.get(`${o.id}:good`) ?? 0,
      scrap: counts.get(`${o.id}:scrap`) ?? 0,
      split: round3(kids.filter((k) => k.split_at_operation_id === o.id).reduce((n, k) => n + k.qty, 0)),
    }));
    const flow = flowOf(num(row.qty), flowOps, policy);
    const ops = mine.map((o, i): JobOperation => {
      const f = flow[i]!;
      const fo = flowOps[i]!;
      const spent = spentOn.get(o.id) ?? 0;
      const setup = num(o.setup_minutes);
      const each = num(o.est_minutes);
      return {
        id: o.id, seq: o.seq, name: o.name, description: o.description, status: fo.status,
        state_reason: o.state_reason, blocked_by: o.blocked_by, state_since: o.state_since ? new Date(o.state_since).toISOString() : null,
        work_centre: o.work_centre, required_skill: o.required_skill,
        resource_module: o.resource_module, resource_type: o.resource_type, resource_id: o.resource_id,
        setup_minutes: setup, est_minutes: each,
        good: fo.good, scrap: fo.scrap, rework: counts.get(`${o.id}:rework`) ?? 0, split: fo.split,
        arrived: f.arrived, available: f.available, reportable: f.reportable, remaining: f.remaining,
        minutes: spent,
        minutes_left: minutesLeft({ setup_minutes: setup, est_minutes: each, started: spent > 0 || fo.good + fo.scrap > 0 }, f.remaining),
        working: clocks.filter((k) => k.operation_id === o.id).map((k) => ({ who: k.who, worker_id: k.worker_id, worker_name: k.worker_name, kind: k.kind, started_at: new Date(k.started_at).toISOString() })),
      };
    });
    out.set(row.id, { row, buildName: build_name, ops, flow, policy, children: kids });
  }
  return out;
}

async function load(db: Db, id: string): Promise<Loaded | null> {
  return (await loadMany(db, [id])).get(id) ?? null;
}

/** These jobs and every portion split off them, however deep. */
async function loadFamilies(db: Db, ids: readonly string[]): Promise<Map<string, Loaded>> {
  const all = new Map<string, Loaded>();
  for (let next = [...ids]; next.length; ) {
    const got = await loadMany(db, next);
    for (const [id, l] of got) all.set(id, l);
    next = [...got.values()].flatMap((l) => l.children.map((k) => k.id)).filter((id) => !all.has(id));
  }
  return all;
}

interface Totals { made: number; scrap: number; minutes: number }

/** Good, scrap and minutes of a job and every portion split off it. */
function totals(l: Loaded, family: ReadonlyMap<string, Loaded>): Totals {
  const t: Totals = {
    made: madeBy(l.flow, num(l.row.qty)),
    scrap: l.ops.reduce((n, o) => n + o.scrap, 0),
    minutes: l.ops.reduce((n, o) => n + o.minutes, 0),
  };
  for (const k of l.children) {
    const child = family.get(k.id);
    if (!child) continue;
    const ct = totals(child, family);
    t.made += ct.made;
    t.scrap += ct.scrap;
    t.minutes += ct.minutes;
  }
  return { made: round3(t.made), scrap: round3(t.scrap), minutes: round3(t.minutes) };
}

const partOf = (l: Loaded) => l.row.part_label || l.buildName;

function view(l: Loaded, family: ReadonlyMap<string, Loaded>): Job {
  const t = totals(l, family);
  const portions = l.children.map((k) => {
    const child = family.get(k.id);
    const ct = child ? totals(child, family) : { made: 0, scrap: 0 };
    return { id: k.id, job_no: k.job_no, qty: k.qty, made: ct.made, scrap: ct.scrap, status: k.status };
  });
  const r = l.row;
  const day = r.due_date as unknown;
  return {
    id: r.id, job_no: r.job_no ?? "", build_id: r.build_id, build_name: l.buildName, part: partOf(l), item_rev: r.item_rev,
    qty: num(r.qty), made: t.made, scrap: t.scrap, status: r.status,
    due_date: day instanceof Date ? localDay(day) : (r.due_date ?? null), priority: r.priority,
    customer: r.customer, customer_po: r.customer_po, spec: r.spec, notes: r.notes, metadata: (r.metadata ?? {}) as Record<string, unknown>,
    parent_id: r.parent_id, source_kind: r.source_kind, source_id: r.source_id,
    released_at: r.released_at ? new Date(r.released_at).toISOString() : null,
    closed_at: r.closed_at ? new Date(r.closed_at).toISOString() : null,
    short_reason: r.short_reason,
    operations: l.ops, portions,
  };
}

/** pg reads a `date` as local midnight; the day it names is its local day. */
const localDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export async function readJob(db: Db, id: string): Promise<Job | null> {
  const family = await loadFamilies(db, [id]);
  const l = family.get(id);
  return l ? view(l, family) : null;
}

/** These jobs in one read, for a list that names them. */
export async function readJobs(db: Db, ids: readonly string[]): Promise<Job[]> {
  const family = await loadFamilies(db, ids);
  return ids.flatMap((id) => { const l = family.get(id); return l ? [view(l, family)] : []; });
}

/** What a job can be filtered by, straight in the query. */
export const JOB_COLUMNS = ["job_no", "customer", "customer_po", "status", "due_date", "spec", "notes", "qty"] as const;

export interface JobFilter {
  status?: "open" | "closed" | "all";
  q?: string;
  build_id?: string;
  source_kind?: string;
  source_id?: string;
  /** Exact matches on the job's own columns, as a saved view asks for them. */
  where?: Partial<Record<(typeof JOB_COLUMNS)[number], string | null>>;
  limit: number;
  offset: number;
  /** Fields this reader may not read, so a search never finds a job by one. */
  unreadable?: ReadonlySet<string>;
}

/** Jobs, soonest due first while they are open and latest closed first after. */
export async function listJobs(db: Db, f: JobFilter): Promise<{ items: Job[]; total: number | null; complete: boolean }> {
  let q = db.selectFrom("builds_planned").innerJoin("builds_builds", "builds_builds.id", "builds_planned.build_id")
    .select("builds_planned.id as id").select(sql<string>`count(*) over()`.as(TOTAL_COLUMN)).where("released_at", "is not", null);
  if (f.unreadable?.has("status")) throw new ActionRefusal("The jobs list needs status. Ask someone allowed to read job status.");
  if (f.status !== "all") q = f.status === "closed" ? q.where("builds_planned.status", "!=", "planned") : q.where("builds_planned.status", "=", "planned");
  if (f.build_id) q = q.where("builds_planned.build_id", "=", f.build_id);
  for (const [k, v] of Object.entries(f.where ?? {}).filter(([field]) => !f.unreadable?.has(field))) q = v === null ? q.where(sql.ref(`builds_planned.${k}`), "is", null) : q.where(sql<boolean>`${sql.ref(`builds_planned.${k}`)}::text = ${v}`);
  if (f.source_kind) q = q.where("builds_planned.source_kind", "=", f.source_kind);
  if (f.source_id) q = q.where("builds_planned.source_id", "=", f.source_id);
  if (f.q?.trim()) q = q.where((eb) => textSearchWhere(eb, f.q, { unreadable: f.unreadable, text: ["job_no", "customer", "customer_po", "part_label", "builds_builds.name"] })!);
  const rows = await q.$if(!f.unreadable?.has("closed_at"), (qb) => qb.orderBy(sql`closed_at desc nulls first`)).$if(!f.unreadable?.has("due_date"), (qb) => qb.orderBy(sql`due_date asc nulls last`)).$if(!f.unreadable?.has("priority"), (qb) => qb.orderBy("priority", "desc")).orderBy("builds_planned.id")
    .limit(f.limit).offset(f.offset).execute();
  const page = pagedAnswer(rows, { limit: f.limit, offset: f.offset });
  const family = await loadFamilies(db, page.items.map((r) => r.id));
  return { ...page, items: page.items.flatMap((r) => { const l = family.get(r.id); return l ? [view(l, family)] : []; }) };
}

export const WHO_MAY_RELEASE = "An admin, or anyone granted Release to the floor.";

export interface ReadyToRelease {
  planned_id: string;
  build_id: string;
  part: string;
  qty: number;
  due_date: string | null;
  customer: string | null;
  customer_po: string | null;
  job_no: string | null;
  who_may_release: string;
  release_action: string;
  item_rev: string | null;
  /** Made to a revision: the steps it was estimated at beside the revision's. */
  own_plan: OwnPlan | null;
  stopped?: JobStop | null;
}

/** Runs another module planned for a record (an accepted estimate) that nobody has put on the floor yet:
 *  they are shown at once, with who may release them, so an accepted job is never invisible. */
export async function readyToRelease(db: Db, q = "", unreadable?: ReadonlySet<string>): Promise<ReadyToRelease[]> {
  if (unreadable?.has("status")) throw new ActionRefusal("The jobs list needs status. Ask someone allowed to read job status.");
  const rows = await db.selectFrom("builds_planned").innerJoin("builds_builds", "builds_builds.id", "builds_planned.build_id")
    .select(["builds_planned.id as id", "builds_planned.build_id as build_id", "builds_planned.qty as qty", "builds_planned.due_date as due_date", "builds_builds.name as name", "builds_builds.metadata as metadata", "builds_planned.item_rev as item_rev", "builds_planned.asked_plan as asked_plan"])
    .where("builds_planned.released_at", "is", null).where("builds_planned.status", "=", "planned").where("builds_planned.assembly", "is", null)
    .where(sql<boolean>`(builds_builds.metadata #>> '{made_for,id}' is not null or builds_planned.asked_plan is not null)`)
    .$if(!unreadable?.has("due_date"), (qb) => qb.orderBy(sql`builds_planned.due_date asc nulls last`)).$if(!unreadable?.has("created_at"), (qb) => qb.orderBy("builds_planned.created_at")).orderBy("builds_planned.id").limit(q ? 2_000 : 200).execute();
  const want = q.trim().toLowerCase();
  const recipes = new Map<string, RecipeStep[]>();
  const shared = [...new Set(rows.filter((r) => r.asked_plan).map((r) => r.build_id))];
  if (shared.length) for (const s of await db.selectFrom("builds_operations").select(["build_id", "name", "est_minutes", "setup_minutes", "work_centre"]).where("build_id", "in", shared).where("planned_id", "is", null).orderBy("seq").orderBy("created_at").execute()) (recipes.get(s.build_id) ?? recipes.set(s.build_id, []).get(s.build_id)!).push(s);
  const all = rows.map((r) => {
    const m = (r.asked_plan ?? r.metadata ?? {}) as RoutingMetadata;
    const day = r.due_date as unknown;
    return {
      planned_id: r.id, build_id: r.build_id, part: r.name, qty: num(r.qty), due_date: day instanceof Date ? localDay(day) : ((r.due_date as string | null) ?? null),
      customer: m.customer?.name ?? null, customer_po: m.customer_po ?? null, job_no: m.job_no ?? null,
      who_may_release: WHO_MAY_RELEASE, release_action: "builds:release-job", item_rev: r.item_rev,
      own_plan: r.asked_plan && r.item_rev ? comparePlans(r.asked_plan, r.item_rev, recipes.get(r.build_id) ?? [], num(r.qty)) : null,
    };
  });
  return want ? all.filter((r) => [
    { value: r.job_no, fields: ["job_no", "metadata"] },
    { value: r.part, fields: ["part", "name", "part_label"] },
    { value: r.customer, fields: ["customer", "customer_name", "metadata"] },
    { value: r.customer_po, fields: ["customer_po", "metadata"] },
  ].some(({ value, fields }) => !fields.some((field) => unreadable?.has(field)) && textHas(value, want))) : all;
}

/** The same jobs, each saying what stops it: a list never shows a job as plainly ready when the gate would refuse it. */
export async function withStops<T extends { build_id: string }>(db: Db, orgId: string, rows: readonly T[], runOf: (r: T) => string): Promise<Array<T & { stopped: JobStop | null }>> {
  const stops = await stopsOn(orgId, db, rows.map((r) => ({ build_id: r.build_id, planned_id: runOf(r) })));
  return rows.map((r, i) => ({ ...r, stopped: stops[i] ?? null }));
}

/** Put a name to everyone at work on these operations: a worker by the badge, anybody else by their login. */
export async function nameWorking(orgId: string, ops: readonly JobOperation[]): Promise<void> {
  const at = ops.flatMap((o) => o.working);
  const ids = [...new Set(at.filter((w) => !w.worker_name && w.who.startsWith("user:")).map((w) => w.who.slice(5)))].filter((id) => id !== "nobody");
  const names = ids.length ? await platform().accounts.displayNames(orgId, ids) : {};
  for (const w of at) w.name = w.worker_name ?? names[w.who.slice(5)] ?? null;
}

/** One job as its page and the assistant read it, with what stops it while it is open. */
export async function readJobNow(db: Db, orgId: string, id: string): Promise<Job | null> {
  const job = await readJob(db, id);
  if (job) await nameWorking(orgId, job.operations);
  return job && job.status === "planned" ? (await withStops(db, orgId, [job], (j) => j.id))[0]! : job;
}

/** How many good ones each of these jobs has made, portions included. */
export async function madeByJobs(db: Db, ids: string[]): Promise<Map<string, Totals>> {
  const family = await loadFamilies(db, ids);
  return new Map(ids.flatMap((id) => { const l = family.get(id); return l ? [[id, totals(l, family)] as const] : []; }));
}

/** What each of these jobs has left to work, on its own operations: a portion is a job of its own on the schedule. */
export async function jobLoads(db: Db, ids: string[]): Promise<Map<string, { minutes_left: number; scrap: number }>> {
  return new Map([...(await loadMany(db, ids))].map(([id, l]) => [id, {
    minutes_left: round3(l.ops.reduce((n, o) => n + (o.status === "done" || o.status === "skipped" ? 0 : o.minutes_left), 0)),
    scrap: round3(l.ops.reduce((n, o) => n + o.scrap, 0)),
  }]));
}

// ── one change ──

interface Change {
  day: string;
  costJobs: Set<string>;
  trx: Trx;
  orgId: string;
  who: Who;
  /** Sent after the transaction commits, in order. */
  later: Array<{ name: string; payload: Record<string, unknown> }>;
  log: (action: "job_created" | "job_closed", jobId: string, diff?: Record<string, unknown>) => Promise<void>;
}

async function rootOf(db: Db, id: string): Promise<string | null> {
  let at = id;
  for (let depth = 0; depth < 50; depth++) {
    const r = await db.selectFrom("builds_planned").select(["parent_id"]).where("id", "=", at).executeTakeFirst();
    if (!r) return null;
    if (!r.parent_id) return at;
    at = r.parent_id;
  }
  return at;
}

async function change<T>(db: Db, orgId: string, who: Who, jobId: string | null, work: (c: Change) => Promise<T>): Promise<T> {
  // The day of whoever does it, as the rate form dates a rate (#9869).
  const day = await platform().accounts.dayFor(who.userId);
  const costJobs = new Set<string>();
  const later: Change["later"] = [];
  const out = await platform().activity.transaction(orgId, db, async (trx, log) => {
    if (jobId) {
      const root = await rootOf(trx, jobId);
      if (!root) throw new ActionRefusal("That job is not here.");
      await trx.selectFrom("builds_planned").select("id").where("id", "=", root).forUpdate().execute();
    }
    const result = await work({
      trx, orgId, who, later, day, costJobs,
      log: (action, id, diff) => log({ orgId, userId: who.userId, action, ref: { module: "builds", entityType: "job", entityId: id }, diff }),
    });
    for (const e of later) await keepEvent(trx, `builds:${String(e.payload.buildId ?? jobId ?? e.payload.plannedId)}`, e.name, e.payload);
    return result;
  });
  for (const id of costJobs) await tellJobCosts(db, orgId, id);
  await deliverKeptEvents(orgId, db, later.map(e => `builds:${String(e.payload.buildId ?? jobId ?? e.payload.plannedId)}`));
  return out;
}

async function note(c: Change, plannedId: string, e: { kind: string; operationId?: string | null; from?: string | null; to?: string | null; quantity?: number | null; reason?: string | null; system?: boolean }) {
  c.costJobs.add(plannedId);
  await c.trx.insertInto("builds_job_events").values({
    planned_id: plannedId, operation_id: e.operationId ?? null, kind: e.kind,
    from_status: e.from ?? null, to_status: e.to ?? null,
    quantity: e.quantity == null ? null : String(e.quantity), reason: e.reason ?? null,
    user_id: e.system ? null : c.who.userId, worker_id: e.system ? null : (c.who.workerId ?? null), worker_name: e.system ? null : (c.who.workerName ?? null),
  }).execute();
}

async function setStatus(c: Change, l: Loaded, op: JobOperation, to: JobOpStatus, o: { kind: string; reason?: string | null; blockedBy?: string | null; system?: boolean }) {
  if (op.status === to && !o.reason) return;
  await c.trx.updateTable("builds_operations").set({ status: to, state_reason: o.reason ?? null, blocked_by: o.blockedBy ?? null, state_since: new Date(), updated_at: new Date() }).where("id", "=", op.id).execute();
  await note(c, l.row.id, { kind: o.kind, operationId: op.id, from: op.status, to, reason: o.reason, system: o.system });
  op.status = to;
}

async function openJob(c: Change, jobId: string): Promise<Loaded> {
  const l = await load(c.trx, jobId);
  if (!l) throw new ActionRefusal("That job is not here.");
  if (l.row.status !== "planned") throw new ActionRefusal(`${l.row.job_no} is ${l.row.status === "done" ? "closed" : "cancelled"}, so nothing more can be done on it.`);
  return l;
}

/** The operation somebody means: its id, its name, or its place in the routing. */
export function findOperation<T extends { id: string; name: string; seq: number }>(ops: readonly T[], named: unknown): T {
  const want = typeof named === "string" || typeof named === "number" ? String(named).trim() : "";
  const names = ops.map((o) => o.name).join(", ");
  if (!want) throw new ActionRefusal(`Say which operation: ${names}.`);
  const hit = ops.filter((o) => o.id === want || o.name.toLowerCase() === want.toLowerCase());
  if (hit.length === 1) return hit[0]!;
  if (hit.length > 1) throw new ActionRefusal(`More than one operation is called "${want}". Say which by its place in the routing.`);
  const placed = ops.filter((o) => String(o.seq) === want);
  if (placed.length === 1) return placed[0]!;
  throw new ActionRefusal(`No operation called "${want}". The operations are ${names}.`);
}

const eventBase = (c: Change, l: Loaded) => ({ orgId: c.orgId, buildId: l.row.build_id, plannedId: l.row.id, jobId: l.row.id, jobNo: l.row.job_no, parentId: l.row.parent_id });
const workerBase = (c: Change) => ({ workerId: c.who.workerId ?? null, workerName: c.who.workerName ?? null });

/** Stop the clocks still running on an operation: one person's, or everyone's. */
async function stopClocks(c: Change, l: Loaded, op: JobOperation, only?: string, at?: Date): Promise<number> {
  let q = c.trx.updateTable("builds_op_clocks").set({ stopped_at: at ? sql<Date>`greatest(${at}::timestamptz, started_at)` : sql<Date>`greatest(now(), started_at)` }).where("operation_id", "=", op.id).where("stopped_at", "is", null);
  if (only) q = q.where("who", "=", only);
  const stopped = await q.returningAll().execute();
  for (const s of stopped) {
    const minutes = Math.round(((new Date(s.stopped_at!).getTime() - new Date(s.started_at).getTime()) / 60_000) * 100) / 100;
    const t = await c.trx.insertInto("builds_op_time").values({
      operation_id: op.id, build_id: l.row.build_id, planned_id: l.row.id, kind: s.kind, minutes: String(minutes), notes: null,
      logged_by: s.user_id, worker_id: s.worker_id, worker_name: s.worker_name,
    }).returning(["id"]).executeTakeFirstOrThrow();
    op.minutes = round3(op.minutes + minutes);
    c.later.push({ name: "builds.operation.time_logged", payload: { ...eventBase(c, l), eventKey: t.id, operationId: op.id, operationName: op.name, kind: s.kind, minutes, workerId: s.worker_id, workerName: s.worker_name, endedAt: new Date(s.stopped_at!).toISOString() } });
  }
  op.working = only ? op.working.filter((w) => w.who !== only) : [];
  return stopped.length;
}

/** Bring every operation's state in line with the counts, close the job when
 *  the last piece is through, and then the job it was split from. */
async function settle(c: Change, jobId: string): Promise<void> {
  const l = await load(c.trx, jobId);
  if (!l || l.row.status !== "planned") return;
  for (const [i, op] of l.ops.entries()) {
    const f = l.flow[i]!;
    let to = settleStatus({ id: op.id, status: op.status, good: op.good, scrap: op.scrap, split: op.split }, f, l.policy);
    // Nobody is on it and there is nothing in front of it: it waits for more.
    if (to === "doing" && !op.working.length && f.available <= 0 && !l.policy.allow_out_of_sequence) to = "waiting";
    if (to === op.status) continue;
    if (to === "done") await stopClocks(c, l, op);
    await setStatus(c, l, op, to, { kind: "state", system: true });
    if (to === "done") {
      c.later.push({ name: "builds.operation.completed", payload: { ...eventBase(c, l), ...workerBase(c), operationId: op.id, name: op.name, operationName: op.name, workCentre: op.work_centre, qty: op.good, scrap: op.scrap, rework: op.rework, minutes: op.minutes } });
    }
  }
  if (!l.ops.length) return;
  const through = l.ops.every((o) => o.status === "done" || o.status === "skipped") && l.children.every((k) => k.status !== "planned");
  if (through) await finish(c, l, null);
}

async function finish(c: Change, l: Loaded, shortReason: string | null): Promise<void> {
  await c.trx.updateTable("builds_planned").set({ status: "done", closed_at: new Date(), short_reason: shortReason, updated_at: new Date() }).where("id", "=", l.row.id).execute();
  const family = await loadFamilies(c.trx, l.children.map((k) => k.id));
  const t = totals(l, family);
  await note(c, l.row.id, { kind: "closed", quantity: t.made, reason: shortReason, system: !shortReason });
  await c.log("job_closed", l.row.id, { name: l.row.job_no, made: t.made, scrap: t.scrap, ...(shortReason ? { reason: shortReason } : {}) });
  c.later.push({ name: "builds.job.closed", payload: {
    ...eventBase(c, l), qty: num(l.row.qty), made: t.made, scrap: t.scrap, minutes: t.minutes, short: t.made < num(l.row.qty), reason: shortReason,
    sourceKind: l.row.source_kind, sourceId: l.row.source_id, operations: familyOps(l, family),
  } });
  // The schedule's own word for a plan that is through; a portion is not one somebody planned.
  if (!l.row.parent_id) c.later.push({ name: "builds.planned.completed", payload: { orgId: c.orgId, plannedId: l.row.id, buildId: l.row.build_id, sourceKind: l.row.source_kind, sourceId: l.row.source_id, made: t.made } });
  if (l.row.parent_id) await settle(c, l.row.parent_id);
}

/** What each operation was planned to take and what it took, portions included, for the estimate and the books. */
function familyOps(l: Loaded, family: ReadonlyMap<string, Loaded>): Array<Record<string, unknown>> {
  const own: Array<Record<string, unknown>> = l.ops.map((o) => ({
    jobId: l.row.id, operationId: o.id, name: o.name, workCentre: o.work_centre, resourceModule: o.resource_module, resourceType: o.resource_type, resourceId: o.resource_id,
    setupMinutes: o.setup_minutes, runMinutesEach: o.est_minutes, minutes: o.minutes, good: o.good, scrap: o.scrap, rework: o.rework,
  }));
  for (const k of l.children) {
    const child = family.get(k.id);
    if (child) own.push(...familyOps(child, family));
  }
  return own;
}

// ── making a job ──

export interface OperationInput {
  name: string;
  description?: string | null;
  setup_minutes?: number | null;
  est_minutes?: number | null;
  work_centre?: string | null;
  required_skill?: string | null;
  resource_module?: string | null;
  resource_type?: string | null;
  resource_id?: string | null;
}

export interface ReleaseInput {
  job_no?: string | null;
  customer?: string | null;
  customer_po?: string | null;
  part_label?: string | null;
  spec?: string | null;
  notes?: string | null;
  operations?: OperationInput[];
}

/** The next J-number, or the one somebody gave, under a lock held to the end of the transaction. */
async function jobNumber(trx: Trx, wanted?: string | null): Promise<string> {
  await sql`select pg_advisory_xact_lock(hashtextextended('builds:job-number', 0))`.execute(trx);
  const given = wanted?.trim();
  if (given) {
    const taken = await trx.selectFrom("builds_planned").select("id").where(sql<string>`lower(job_no)`, "=", given.toLowerCase()).executeTakeFirst();
    if (taken) throw new ActionRefusal(`Another job is already ${given}. Give this one its own number, or leave it empty for the next one.`);
    return given;
  }
  const top = await trx.selectFrom("builds_planned").select(sql<string | null>`max((substring(job_no from '^J-([0-9]{1,15})$'))::bigint)::text`.as("top")).executeTakeFirst();
  return `J-${Math.max(1000, num(top?.top)) + 1}`;
}

async function addOperations(trx: Trx, plannedId: string, buildId: string, ops: Array<OperationInput & { source_operation_id?: string | null }>) {
  if (!ops.length) return;
  const sources = ops.flatMap((o) => o.source_operation_id ? [o.source_operation_id] : []);
  const metadata = new Map((sources.length ? await trx.selectFrom("builds_operations").select(["id", "metadata", "cost_rate"]).where("id", "in", sources).execute() : []).map((o) => [o.id, o]));
  await trx.insertInto("builds_operations").values(ops.map((o, i) => ({
    build_id: buildId, planned_id: plannedId, seq: i + 1, name: o.name.trim(), description: o.description ?? null, status: "waiting",
    est_minutes: o.est_minutes == null ? null : String(o.est_minutes), setup_minutes: o.setup_minutes == null ? null : String(o.setup_minutes),
    work_centre: o.work_centre?.trim() || null, required_skill: o.required_skill?.trim() || null,
    resource_module: o.resource_module ?? null, resource_type: o.resource_type ?? null, resource_id: o.resource_id ?? null,
    cost_rate: metadata.get(o.source_operation_id ?? "")?.cost_rate ?? null,
    source_operation_id: o.source_operation_id ?? null, metadata: sql`${JSON.stringify(metadata.get(o.source_operation_id ?? "")?.metadata ?? {})}::jsonb`, state_since: new Date(),
  }))).execute();
}

/** What a routing made for another record keeps in its metadata (builds:plan-routing). */
interface RoutingMetadata {
  job_no?: string;
  customer?: { id?: string | null; name?: string | null };
  customer_po?: string;
}

/** A recipe step as a job's operation. A step planned by an estimate keeps its setup and its run apart, and where it is done,
 *  in `metadata.plan`; the minutes on the row are those two averaged over the pieces, which would hide the setup. */
function planned(s: { id: string; name: string; description: string | null; est_minutes: unknown; setup_minutes: unknown; work_centre: string | null; required_skill: string | null; resource_module: string | null; resource_type: string | null; resource_id: string | null; metadata?: unknown }, qty: number, resourceLabel: string | null): OperationInput & { source_operation_id?: string | null } {
  const plan = ((s.metadata as { plan?: { work_centre?: string | null; setup_minutes?: unknown; run_minutes?: unknown } } | null)?.plan) ?? null;
  const run = plan && plan.run_minutes != null && qty > 0 ? num(plan.run_minutes) / qty : null;
  return {
    name: s.name, description: s.description,
    est_minutes: run ?? (s.est_minutes == null ? null : num(s.est_minutes)),
    setup_minutes: plan && plan.setup_minutes != null ? num(plan.setup_minutes) : s.setup_minutes == null ? null : num(s.setup_minutes),
    work_centre: s.work_centre ?? plan?.work_centre ?? resourceLabel, required_skill: s.required_skill,
    resource_module: s.resource_module, resource_type: s.resource_type, resource_id: s.resource_id, source_operation_id: s.id,
  };
}

async function release(c: Change, row: BuildsPlanned, input: ReleaseInput): Promise<void> {
  if (row.assembly) throw new ActionRefusal("A board revision is released through its assembly workflow.");
  if (row.released_at) throw new ActionRefusal(`This is already on the floor as ${row.job_no}.`);
  if (row.status !== "planned") throw new ActionRefusal("Only a planned run that is still open can go to the floor.");
  await refuseUnlessInUse(c.trx, row.build_id);
  await assertMayGo(c.orgId, row.build_id, { act: "start", plannedId: row.id, db: c.trx });
  let ops: Array<OperationInput & { source_operation_id?: string | null }> = input.operations ?? [];
  // A routing made for a record in another module (an estimate's job) says who it is for, what it is called
  // and where each step is done, in its metadata: the floor takes those unless the release says otherwise.
  // Made to a revision, the run keeps those words itself, and its steps are the revision's own.
  const made = (row.asked_plan ?? (await c.trx.selectFrom("builds_builds").select("metadata").where("id", "=", row.build_id).executeTakeFirst())?.metadata) as RoutingMetadata | AskedPlan | null | undefined;
  if (!ops.length) {
    const steps = await c.trx.selectFrom("builds_operations").selectAll().where("build_id", "=", row.build_id).where("planned_id", "is", null).orderBy("seq").orderBy("created_at").execute();
    ops = steps.map((s) => planned(s, num(row.qty), row.resource_label));
  }
  if (!ops.length) throw new ActionRefusal("This has no operations yet. Add the steps it goes through, then release it.");
  const job_no = await jobNumber(c.trx, input.job_no ?? made?.job_no);
  await c.trx.updateTable("builds_planned").set({
    job_no, released_at: new Date(), released_by: c.who.userId, cost_on: c.day,
    customer: input.customer ?? made?.customer?.name ?? null, customer_po: input.customer_po ?? made?.customer_po ?? null, part_label: input.part_label ?? null, spec: input.spec ?? null,
    ...(input.notes !== undefined ? { notes: input.notes } : {}), updated_at: new Date(),
  }).where("id", "=", row.id).execute();
  await addOperations(c.trx, row.id, row.build_id, ops);
  await freezeJobRates(c.trx, row.id, c.day);
  await note(c, row.id, { kind: "released", quantity: num(row.qty) });
  await c.log("job_created", row.id, { name: job_no, qty: num(row.qty) });
  c.later.push({ name: "builds.job.released", payload: { orgId: c.orgId, buildId: row.build_id, plannedId: row.id, jobId: row.id, jobNo: job_no, qty: num(row.qty), sourceKind: row.source_kind, sourceId: row.source_id } });
  await settle(c, row.id);
}

/** Put a planned build on the floor: it takes a number and its own routing. */
export async function releasePlan(db: Db, orgId: string, who: Who, plannedId: string, input: ReleaseInput): Promise<Job> {
  await releaseDue(db, orgId);
  await change(db, orgId, who, plannedId, async (c) => {
    const row = await plannedRow(c.trx, plannedId);
    if (!row) throw new ActionRefusal("That planned run is not here.");
    await release(c, row, input);
  });
  return (await readJob(db, plannedId))!;
}

export interface JobInput extends ReleaseInput {
  build_id?: string | null;
  /** What is being made, by name, when no build is named: the build of that name, or a new one. */
  part?: string | null;
  qty: number;
  due_date?: string | null;
  priority?: number | null;
  source_kind?: string | null;
  source_id?: string | null;
}

/** Plan and release in one go. Asking twice for one source record and build gives back the job there is. */
export async function createJob(db: Db, orgId: string, who: Who, input: JobInput): Promise<{ job: Job; created: boolean }> {
  if (!(input.qty > 0)) throw new ActionRefusal("How many is more than zero.");
  await releaseDue(db, orgId);
  const out = await change(db, orgId, who, null, async (c) => {
    if (input.source_kind && input.source_id) await sql`select pg_advisory_xact_lock(hashtextextended(${`builds:job-for:${input.source_kind}:${input.source_id}`}, 0))`.execute(c.trx);
    const part = input.part?.trim();
    let build = input.build_id
      ? await c.trx.selectFrom("builds_builds").select(["id", "name", "metadata"]).where("id", "=", input.build_id).executeTakeFirst()
      : part
        // Revisions of a part share its name: the one in use is the one meant.
        ? await c.trx.selectFrom("builds_builds").leftJoin("builds_item_revisions as r", "r.id", "builds_builds.item_revision_id").select(["builds_builds.id", "builds_builds.name", "builds_builds.metadata"])
          .where(sql<string>`lower(btrim(builds_builds.name))`, "=", part.toLowerCase()).orderBy(sql`r.status is distinct from 'released'`).orderBy("builds_builds.created_at").executeTakeFirst()
        : undefined;
    if (input.build_id && !build) throw new ActionRefusal("That build is not here.");
    if (!build) {
      if (!part) throw new ActionRefusal("Say what the job makes.");
      if (!input.operations?.length) throw new ActionRefusal(`${part} has no routing yet. Give the job its operations, or add a build with its steps first.`);
      build = await c.trx.insertInto("builds_builds").values({ name: part, description: null, output_part_id: null, notes: null }).returning(["id", "name", "metadata"]).executeTakeFirstOrThrow();
      await addRouting(c.trx, build.id, input.operations);
      const made = build;
      c.later.push({ name: "builds.build.created", payload: { orgId, buildId: made.id } });
    }
    if ((build.metadata as { assembly?: unknown } | null)?.assembly) throw new ActionRefusal("A board revision is made through its assembly work order.");
    if (input.source_kind && input.source_id) {
      const open = await c.trx.selectFrom("builds_planned").select(["id"]).where("build_id", "=", build.id).where("source_kind", "=", input.source_kind).where("source_id", "=", input.source_id).where("status", "!=", "cancelled").where("released_at", "is not", null).executeTakeFirst();
      if (open) return { id: open.id, created: false };
    }
    await refuseUnlessInUse(c.trx, build.id, { planning: true });
    const row = await c.trx.insertInto("builds_planned").values({
      build_id: build.id, qty: String(input.qty), due_date: input.due_date ?? null, priority: input.priority ?? 0, resource_label: null, notes: input.notes ?? null,
      source_kind: input.source_kind ?? null, source_id: input.source_id ?? null,
    }).returningAll().executeTakeFirstOrThrow();
    c.later.push({ name: "builds.planned.created", payload: { orgId, plannedId: row.id, buildId: row.build_id, sourceKind: row.source_kind, sourceId: row.source_id } });
    await release(c, row, { ...input, part_label: input.part_label ?? (part && part.toLowerCase() !== build.name.toLowerCase() ? part : null) });
    return { id: row.id, created: true };
  });
  return { job: (await readJob(db, out.id))!, created: out.created };
}

/** A part made for the first time keeps the routing its first job gave it. */
async function addRouting(trx: Trx, buildId: string, ops: OperationInput[]) {
  await trx.insertInto("builds_operations").values(ops.map((o, i) => ({
    build_id: buildId, seq: i + 1, name: o.name.trim(), description: o.description ?? null,
    est_minutes: o.est_minutes == null ? null : String(o.est_minutes), setup_minutes: o.setup_minutes == null ? null : String(o.setup_minutes),
    work_centre: o.work_centre?.trim() || null, required_skill: o.required_skill?.trim() || null,
    resource_module: o.resource_module ?? null, resource_type: o.resource_type ?? null, resource_id: o.resource_id ?? null,
  }))).execute();
}

/** A job started by mistake: cancelled, as long as nobody has worked on it. Checked and
 *  cancelled under the job's own lock, so a count reported at the same moment is never lost. */
export async function takeBackJob(db: Db, orgId: string, who: Who, jobId: string): Promise<Job> {
  await change(db, orgId, who, jobId, async (c) => {
    const l = await openJob(c, jobId);
    if (l.ops.some((o) => o.good || o.scrap || o.rework || o.split || o.minutes || o.working.length || o.status === "skipped")) throw new ActionRefusal(`Work has started on ${l.row.job_no}, so it stays. Cancel it if it should stop.`);
    await c.trx.updateTable("builds_planned").set({ status: "cancelled", updated_at: new Date() }).where("id", "=", jobId).execute();
    await note(c, jobId, { kind: "cancelled", reason: "Started by mistake" });
  });
  return (await readJob(db, jobId))!;
}

// ── working on it ──

/** Blocked by another record (a quality hold, by its reference), which lifts it; a person's own block is anybody's to clear. */
const isHold = (by: string | null): boolean => !!by && by !== "person" && by !== "scrap";

const WORKER = "workforce:worker";

/** The worker somebody named, with the name they go by; refused when there is none. */
export async function whoIs(orgId: string, userId: string | null, workerId?: string | null, session?: unknown): Promise<Who> {
  const id = workerId?.trim();
  if (!id) return { userId };
  const w = /^[0-9a-f-]{36}$/i.test(id) ? await platform().entities.lookup(orgId, WORKER, id).catch(() => null) : null;
  if (!w || w.fields?.active === false) throw new ActionRefusal("That worker is not here. Sign in again.");
  if (!workerSessionMatches(session, orgId, userId, id) && !(userId && (w.fields?.user_id === userId || await platform().auth.userMayRun({ orgId, userId, actionId: "workforce:correct-clock" })))) throw new ActionRefusal("Sign in as this worker, or scan their badge or give their number and PIN.");
  return { userId, workerId: id, workerName: w.title };
}

const whoKey = (w: Who): string => (w.workerId ? `worker:${w.workerId}` : `user:${w.userId ?? "nobody"}`);

/** An operation that asks for a skill is started by somebody who holds it. A
 *  workspace that keeps no workers has nobody to ask, so there it is a note. */
async function refuseWithoutSkill(orgId: string, who: Who, skill: string | null): Promise<void> {
  if (!skill || !(await keepsWorkers(orgId))) return;
  const answer = await askSkill(orgId, who, skill);
  if (answer?.ok && answer.data?.allowed === true) return;
  throw new ActionRefusal(answer?.data?.reason || answer?.error || `This operation needs somebody with ${skill}.`);
}

/** Does this workspace keep a list of workers who sign in at the floor? */
export const keepsWorkers = (orgId: string): Promise<boolean> => platform().entities.listable(orgId, WORKER);

async function askSkill(orgId: string, who: Who, skill: string): Promise<{ ok?: boolean; error?: string; data?: { allowed?: boolean; reason?: string | null } } | null> {
  return (await platform().actions.invoke("workforce:check-skill", {
    orgId, userId: who.userId, scope: "workspace",
    event: { name: null, payload: {}, actor: { user_id: who.userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
    args: { skill, ...(who.workerId ? { worker_id: who.workerId } : { user_id: who.userId }) },
  })) as Awaited<ReturnType<typeof askSkill>>;
}

/** The machine or tool a step runs on, as a record a stop can name. */
function resourcesOf(op: { resource_module: string | null; resource_type: string | null; resource_id: string | null }): BlockRef[] {
  return op.resource_module && op.resource_type && op.resource_id ? [{ kind: `${op.resource_module}:${op.resource_type}`, id: op.resource_id }] : [];
}

export async function startOperation(db: Db, orgId: string, who: Who, jobId: string, named: unknown, kind: "labor" | "setup" = "labor"): Promise<Job> {
  const before = await load(db, jobId);
  if (!before) throw new ActionRefusal("That job is not here.");
  await refuseWithoutSkill(orgId, who, findOperation(before.ops, named).required_skill);
  await change(db, orgId, who, jobId, async (c) => {
    const l = await openJob(c, jobId);
    const op = findOperation(l.ops, named);
    if (op.status === "blocked") throw new ActionRefusal(`${op.name} is blocked${op.state_reason ? `: ${op.state_reason}` : ""}. It has to be cleared first.`);
    if (op.status === "done") throw new ActionRefusal(`${op.name} is done on ${l.row.job_no}.`);
    if (op.status === "skipped") throw new ActionRefusal(`${op.name} was skipped on ${l.row.job_no}. Reopen it to work on it.`);
    await refuseUnlessInUse(c.trx, l.row.build_id, { finishing: true });
    await assertMayGo(orgId, l.row.build_id, { act: "start", plannedId: jobId, resources: resourcesOf(op), db: c.trx });
    if (op.available <= 0 && !(l.policy.allow_out_of_sequence && op.remaining > 0)) {
      const before = l.ops[l.ops.indexOf(op) - 1];
      throw new ActionRefusal(`Nothing has reached ${op.name} yet${before ? `: it is waiting for ${before.name}` : ""}.`);
    }
    const key = whoKey(who);
    if (op.working.some((w) => w.who === key)) return;
    await c.trx.insertInto("builds_op_clocks").values({ planned_id: jobId, operation_id: op.id, kind, who: key, worker_id: who.workerId ?? null, worker_name: who.workerName ?? null, user_id: who.userId, stopped_at: null }).execute();
    if (op.status === "doing") await note(c, jobId, { kind: "started", operationId: op.id, from: "doing", to: "doing" });
    else await setStatus(c, l, op, "doing", { kind: "started" });
    c.later.push({ name: "builds.operation.started", payload: { ...eventBase(c, l), ...workerBase(c), operationId: op.id, operationName: op.name, workCentre: op.work_centre } });
  });
  return (await readJob(db, jobId))!;
}

/** Stop working on it. The operation is paused once nobody is left on it. */
export async function pauseOperation(db: Db, orgId: string, who: Who, jobId: string, named: unknown, reason?: string | null): Promise<Job> {
  await change(db, orgId, who, jobId, async (c) => {
    const l = await openJob(c, jobId);
    const op = findOperation(l.ops, named);
    if (op.status !== "doing") throw new ActionRefusal(`Nobody is working on ${op.name}.`);
    const key = whoKey(who);
    const mine = op.working.some((w) => w.who === key);
    if (op.working.length && !mine) throw new ActionRefusal(`${op.working.map((w) => w.worker_name ?? "Somebody else").join(", ")} started ${op.name}. They stop their own time, or report the pieces done.`);
    await stopClocks(c, l, op, key);
    if (op.working.length) await note(c, jobId, { kind: "stopped", operationId: op.id, from: "doing", to: "doing", reason });
    else await setStatus(c, l, op, "paused", { kind: "paused", reason: reason?.trim() || null });
  });
  return (await readJob(db, jobId))!;
}

export interface Report {
  good?: number;
  scrap?: number;
  rework?: number;
  reason?: string | null;
  /** The press this came from: asked again with the same key, it counts once. */
  request_key?: string | null;
}

export interface Reported {
  job: Job;
  /** The rows this report wrote, for taking it back. */
  report: string[];
  repeated: boolean;
}

/** Count pieces at an operation. Good ones go on to the next. */
export async function reportOperation(db: Db, orgId: string, who: Who, jobId: string, named: unknown, r: Report): Promise<Reported> {
  const counts = (["good", "scrap", "rework"] as const).map((kind) => ({ kind, quantity: round3(num(r[kind])) }));
  if (counts.some((x) => x.quantity < 0)) throw new ActionRefusal("A count is never less than zero. Take a wrong report back instead.");
  const said = counts.filter((x) => x.quantity > 0);
  if (!said.length) throw new ActionRefusal("Say how many were good, scrap or need rework.");
  const reason = r.reason?.trim() || null;
  const key = r.request_key?.trim() || null;
  if (!reason && said.some((x) => x.kind !== "good")) throw new ActionRefusal("Say why for scrap or rework.");
  const out = await change(db, orgId, who, jobId, async (c) => {
    if (key) {
      const already = await c.trx.selectFrom("builds_op_qty").select(["id", "planned_id"]).where("request_key", "=", key).execute();
      if (already.length) {
        if (already.some((a) => a.planned_id !== jobId)) throw new ActionRefusal("That report was already used on another job.");
        return { ids: already.map((a) => a.id), repeated: true };
      }
    }
    const l = await openJob(c, jobId);
    const op = findOperation(l.ops, named);
    if (op.status === "blocked") throw new ActionRefusal(`${op.name} is blocked${op.state_reason ? `: ${op.state_reason}` : ""}. It has to be cleared first.`);
    if (op.status === "skipped") throw new ActionRefusal(`${op.name} was skipped on ${l.row.job_no}. Reopen it to report on it.`);
    await assertMayGo(orgId, l.row.build_id, { act: "report", continuing: op.status === "doing" || op.minutes > 0, plannedId: jobId, resources: resourcesOf(op), db: c.trx });
    const total = round3(said.filter((x) => x.kind !== "rework").reduce((n, x) => n + x.quantity, 0));
    if (total > op.reportable) {
      throw new ActionRefusal(op.reportable > 0
        ? `${op.name} has ${op.reportable} to report and this says ${total}. Check the count${l.policy.over_report_pct ? "" : ", or allow reporting over in the floor rules"}.`
        : `${op.name} has nothing in front of it to report.`);
    }
    const rework = said.find((x) => x.kind === "rework")?.quantity ?? 0;
    if (rework > 0 && rework > round3(op.available - total)) throw new ActionRefusal(`Only ${Math.max(0, round3(op.available - total))} would be left at ${op.name} to rework.`);
    const ids: string[] = [];
    for (const x of said) {
      // check-then-insert: the read above ran under the lock on this job's family
      const row = await c.trx.insertInto("builds_op_qty").values({
        operation_id: op.id, build_id: l.row.build_id, planned_id: jobId, kind: x.kind, quantity: String(x.quantity), reason: x.kind === "good" ? null : reason,
        logged_by: who.userId, worker_id: who.workerId ?? null, worker_name: who.workerName ?? null, request_key: key, source_job_id: null,
      }).returning("id").executeTakeFirstOrThrow();
      ids.push(row.id);
      await note(c, jobId, { kind: x.kind, operationId: op.id, quantity: x.quantity, reason: x.kind === "good" ? null : reason });
      if (x.kind === "scrap") c.later.push({ name: "builds.operation.scrapped", payload: { ...eventBase(c, l), ...workerBase(c), operationId: op.id, operationName: op.name, quantity: x.quantity, reason } });
    }
    c.later.push({ name: "builds.operation.reported", payload: { ...eventBase(c, l), ...workerBase(c), operationId: op.id, operationName: op.name, workCentre: op.work_centre, good: said.find((x) => x.kind === "good")?.quantity ?? 0, scrap: said.find((x) => x.kind === "scrap")?.quantity ?? 0, rework, reason } });
    const scrapNow = round3(op.scrap + (said.find((x) => x.kind === "scrap")?.quantity ?? 0));
    const more = round3(op.available - total) > 0 || !l.flow[l.ops.indexOf(op)]!.settled;
    if (more && scrapNow > op.scrap && pastScrapLimit({ good: op.good, scrap: scrapNow }, l.policy, op.arrived)) {
      await stopClocks(c, l, op);
      await setStatus(c, l, op, "blocked", { kind: "blocked", reason: `Scrap is past the ${l.policy.scrap_limit_pct}% limit`, blockedBy: "scrap", system: true });
    }
    await settle(c, jobId);
    return { ids, repeated: false };
  });
  return { job: (await readJob(db, jobId))!, report: out.ids, repeated: out.repeated };
}

/** Take a wrong count back. Refused once the next operation has worked on those pieces. */
export async function takeBackReport(db: Db, orgId: string, who: Who, jobId: string, ids: string[]): Promise<Job> {
  await change(db, orgId, who, jobId, async (c) => {
    const row = await plannedRow(c.trx, jobId);
    const rows = ids.length ? await c.trx.selectFrom("builds_op_qty").selectAll().where("id", "in", ids).where("planned_id", "=", jobId).where("voided_at", "is", null).execute() : [];
    if (!row || !rows.length) throw new ActionRefusal("That report was already taken back.");
    if (row.status === "cancelled") throw new ActionRefusal(`${row.job_no} is cancelled.`);
    if (row.status === "done") {
      if (row.short_reason) throw new ActionRefusal(`${row.job_no} was closed short, so its counts stand.`);
      if (row.parent_id && (await plannedRow(c.trx, row.parent_id))?.status !== "planned") throw new ActionRefusal("The job this was split from is closed, so its counts stand.");
      await c.trx.updateTable("builds_planned").set({ status: "planned", closed_at: null, updated_at: new Date() }).where("id", "=", jobId).execute();
      await note(c, jobId, { kind: "reopened" });
      c.later.push({ name: "builds.job.reopened", payload: { orgId, buildId: row.build_id, plannedId: jobId, jobId, jobNo: row.job_no, parentId: row.parent_id } });
    }
    await c.trx.updateTable("builds_op_qty").set({ voided_at: new Date(), voided_by: who.userId }).where("id", "in", rows.map((r) => r.id)).execute();
    for (const r of rows) await note(c, jobId, { kind: "taken_back", operationId: r.operation_id, quantity: num(r.quantity), reason: r.kind });
    const l = (await load(c.trx, jobId))!;
    // Pieces already counted further on cannot be un-made here.
    for (const [i, op] of l.ops.entries()) {
      const past = round3(op.good + op.scrap + op.split - l.flow[i]!.arrived);
      const allowed = round3(l.flow[i]!.arrived * (l.policy.over_report_pct / 100));
      if (!l.policy.allow_out_of_sequence && op.status !== "skipped" && past > allowed) throw new ActionRefusal(`${op.name} has already worked on those pieces. Take its report back first.`);
    }
    for (const op of l.ops) {
      const f = l.flow[l.ops.indexOf(op)]!;
      if (op.status === "done" && !(f.settled && f.available <= 0)) await setStatus(c, l, op, f.available > 0 ? "ready" : "waiting", { kind: "state", system: true });
    }
    await settle(c, jobId);
  });
  return (await readJob(db, jobId))!;
}

/** A person's own word on an operation: block it, clear it, skip it, bring it back. */
export async function changeOperation(db: Db, orgId: string, who: Who, jobId: string, named: unknown, to: "block" | "unblock" | "skip" | "reopen", o: { reason?: string | null; blocked_by?: string | null } = {}): Promise<Job> {
  const reason = o.reason?.trim() || null;
  await change(db, orgId, who, jobId, async (c) => {
    const l = await openJob(c, jobId);
    const op = findOperation(l.ops, named);
    if (to === "block") {
      if (op.status === "blocked" && isHold(op.blocked_by)) throw new ActionRefusal(`${op.name} is on hold. Release that hold first.`);
      if (!reason) throw new ActionRefusal("Say what is blocking it.");
      if (op.status === "done" || op.status === "skipped") throw new ActionRefusal(`${op.name} is ${op.status}, so there is nothing to block.`);
      await stopClocks(c, l, op);
      await setStatus(c, l, op, "blocked", { kind: "blocked", reason, blockedBy: o.blocked_by?.trim() || "person" });
      c.later.push({ name: "builds.operation.blocked", payload: { ...eventBase(c, l), operationId: op.id, operationName: op.name, reason, blockedBy: o.blocked_by ?? "person" } });
    } else if (to === "unblock") {
      if (op.status !== "blocked") throw new ActionRefusal(`${op.name} is not blocked.`);
      // Whoever put a hold on it lifts it: a quality hold is not cleared by pressing Clear here.
      if (op.blocked_by && isHold(op.blocked_by) && o.blocked_by !== op.blocked_by) throw new ActionRefusal(`${op.state_reason ?? "A hold"} is what blocks ${op.name}. Release that hold first.`);
      await setStatus(c, l, op, "waiting", { kind: "unblocked", reason });
    } else if (to === "skip") {
      if (!reason) throw new ActionRefusal("Say why it is skipped.");
      if (op.status === "done" || op.status === "skipped") throw new ActionRefusal(`${op.name} is already ${op.status}.`);
      if (op.status === "blocked") throw new ActionRefusal(`${op.name} is blocked. Clear it before skipping it.`);
      await stopClocks(c, l, op);
      await setStatus(c, l, op, "skipped", { kind: "skipped", reason });
    } else {
      if (op.status !== "skipped") throw new ActionRefusal(`${op.name} was not skipped.`);
      const next = l.ops[l.ops.indexOf(op) + 1];
      if (next && next.good + next.scrap + next.split > op.good) throw new ActionRefusal(`${next.name} has already worked on pieces that skipped ${op.name}, so it stays skipped.`);
      await setStatus(c, l, op, "waiting", { kind: "reopened", reason });
    }
    await settle(c, jobId);
  });
  return (await readJob(db, jobId))!;
}

export interface SplitInput {
  /** The operation the pieces are in front of now. */
  operation: unknown;
  qty: number;
  reason?: string | null;
  /** Send them back to this earlier operation instead of on from here. */
  back_to?: unknown;
  /** Work to do on them first, that the routing does not have: "Strip", "Regrind". */
  rework_step?: string | null;
}

/** Send some of the pieces on as a job of their own: ahead of the rest, or back for rework. */
export async function splitJob(db: Db, orgId: string, who: Who, jobId: string, s: SplitInput): Promise<{ job: Job; portion: Job }> {
  const qty = round3(num(s.qty));
  if (!(qty > 0)) throw new ActionRefusal("Say how many to split off.");
  const childId = await change(db, orgId, who, jobId, async (c) => {
    const l = await openJob(c, jobId);
    const op = findOperation(l.ops, s.operation);
    if (op.status === "blocked" && isHold(op.blocked_by)) throw new ActionRefusal(`${op.name} is on hold, so its pieces stay where they are until the hold is released.`);
    if (qty > op.available) throw new ActionRefusal(`${op.name} has ${op.available} in front of it, so ${qty} cannot be split off there.`);
    const here = l.ops.indexOf(op);
    const from = s.back_to == null || s.back_to === "" ? here : l.ops.indexOf(findOperation(l.ops, s.back_to));
    if (from > here) throw new ActionRefusal("Pieces go back to an earlier operation, or on from where they are.");
    const extra = s.rework_step?.trim();
    const rework = !!extra || from < here;
    if (qty === op.available && l.ops.length && here === 0 && op.arrived === op.available && !rework) throw new ActionRefusal("That is the whole job. Split off part of it.");
    const siblings = await c.trx.selectFrom("builds_planned").select(({ fn }) => fn.countAll<string>().as("n")).where("parent_id", "=", jobId).executeTakeFirstOrThrow();
    const job_no = `${l.row.job_no}-${num(siblings.n) + 1}`;
    // check-then-insert: the count above ran under the lock on this job's family
    const child = await c.trx.insertInto("builds_planned").values({
      build_id: l.row.build_id, qty: String(qty), due_date: l.row.due_date, priority: l.row.priority, resource_label: l.row.resource_label, notes: s.reason?.trim() || null,
      cost_on: l.row.cost_on, source_kind: null, source_id: null, parent_id: jobId, split_at_operation_id: op.id, job_no, released_at: new Date(), released_by: who.userId,
      customer: l.row.customer, customer_po: l.row.customer_po, part_label: l.row.part_label, spec: l.row.spec,
    }).returning("id").executeTakeFirstOrThrow();
    const rest = l.ops.slice(from).filter((o) => o.status !== "skipped").map((o) => ({ ...o, source_operation_id: o.id }));
    await addOperations(c.trx, child.id, l.row.build_id, [...(extra ? [{ name: extra, work_centre: op.work_centre }] : []), ...rest]);
    if (extra) {
      const parentRate = await c.trx.selectFrom("builds_operations").select("cost_rate").where("id", "=", op.id).executeTakeFirstOrThrow();
      await c.trx.updateTable("builds_operations").set({ cost_rate: parentRate.cost_rate }).where("planned_id", "=", child.id).where("seq", "=", 1).execute();
    }
    await note(c, jobId, { kind: rework ? "rework_split" : "split", operationId: op.id, quantity: qty, reason: s.reason?.trim() || null });
    await note(c, child.id, { kind: "released", quantity: qty, reason: s.reason?.trim() || null });
    await c.log("job_created", child.id, { name: job_no, qty });
    c.later.push({ name: "builds.job.split", payload: { ...eventBase(c, l), portionId: child.id, portionNo: job_no, operationId: op.id, operationName: op.name, qty, rework, reason: s.reason ?? null } });
    await settle(c, child.id);
    await settle(c, jobId);
    return child.id;
  });
  return { job: (await readJob(db, jobId))!, portion: (await readJob(db, childId))! };
}

/** Close a job that will not make them all. What was not made is said, and why. */
export async function closeShort(db: Db, orgId: string, who: Who, jobId: string, reason: string): Promise<Job> {
  const why = reason.trim();
  if (!why) throw new ActionRefusal("Say why it closes with fewer than were ordered.");
  await change(db, orgId, who, jobId, async (c) => {
    const l = await openJob(c, jobId);
    const open = l.children.filter((k) => k.status === "planned");
    if (open.length) throw new ActionRefusal(`${open.map((k) => k.job_no).join(", ")} ${open.length === 1 ? "is" : "are"} still open. Finish or close ${open.length === 1 ? "it" : "them"} first.`);
    const held = l.ops.find((o) => o.status === "blocked" && isHold(o.blocked_by));
    if (held) throw new ActionRefusal(`${held.state_reason ?? "A hold"} is on ${held.name}. Release that hold first.`);
    for (const op of l.ops) {
      if (op.status === "done" || op.status === "skipped") continue;
      await stopClocks(c, l, op);
      // Done with what it made, never skipped: a skipped operation passes on what was waiting there.
      await setStatus(c, l, op, "done", { kind: "closed_short", reason: why });
    }
    await finish(c, l, why);
  });
  return (await readJob(db, jobId))!;
}

/** One more operation at the end of a job that is still open. */
async function appendStep(c: Change, row: BuildsPlanned, step: OperationInput & { source_operation_id: string }): Promise<void> {
  const top = await c.trx.selectFrom("builds_operations").select(sql<number>`coalesce(max(seq), 0)`.as("m")).where("planned_id", "=", row.id).executeTakeFirst();
  const added = await c.trx.insertInto("builds_operations").values({
    build_id: row.build_id, planned_id: row.id, seq: num(top?.m) + 1, name: step.name.trim(), description: step.description ?? null, status: "waiting",
    est_minutes: step.est_minutes == null ? null : String(step.est_minutes), setup_minutes: step.setup_minutes == null ? null : String(step.setup_minutes),
    work_centre: step.work_centre?.trim() || null, required_skill: step.required_skill?.trim() || null,
    resource_module: step.resource_module ?? null, resource_type: step.resource_type ?? null, resource_id: step.resource_id ?? null,
    source_operation_id: step.source_operation_id, state_since: new Date(),
  }).returning("id").executeTakeFirstOrThrow();
  await freezeJobRatesForAddedStep(c.trx, added.id, step.work_centre ?? null, row.cost_on);
  await note(c, row.id, { kind: "step_added", operationId: added.id, reason: step.name, system: !c.who.userId });
  await settle(c, row.id);
}

/** A step added to a build's routing reaches the jobs of that build that are still open, at the end of each: a
 *  released job works from its own copy of the routing, so the recipe alone would tell nobody on the floor to do it. */
export async function stepAddedToBuild(db: Db, orgId: string, who: Who, buildId: string, step: OperationInput & { source_operation_id: string }): Promise<void> {
  const open = await db.selectFrom("builds_planned").select("id").where("build_id", "=", buildId).where("released_at", "is not", null).where("status", "=", "planned").orderBy("created_at").execute();
  for (const j of open) {
    await change(db, orgId, who, j.id, async (c) => {
      const row = await plannedRow(c.trx, j.id);
      if (!row || row.status !== "planned") return;
      if (await c.trx.selectFrom("builds_operations").select("id").where("planned_id", "=", j.id).where("source_operation_id", "=", step.source_operation_id).executeTakeFirst()) return;
      await appendStep(c, row, step);
    });
  }
}

export interface PickedJob { id: string; job_no: string }

/** The open job of a build a quality decision is about, by its number or id. Every job made to one revision shares
 *  the build, so with more than one open nobody guesses: the wrong one is another customer's. */
export async function openJobOf(db: Db, buildId: string, named: string | null): Promise<PickedJob> {
  const open = await db.selectFrom("builds_planned").select(["id", "job_no", "customer", "qty"]).where("build_id", "=", buildId).where("released_at", "is not", null).where("status", "=", "planned").orderBy("created_at").execute();
  if (!open.length) throw new ActionRefusal("There is no open job on the floor for this. Release a job for this build, then decide the report again.");
  const want = named?.trim().toLowerCase();
  const hit = want ? open.filter((j) => j.id === want || j.job_no?.toLowerCase() === want) : open;
  if (hit.length === 1) return { id: hit[0]!.id, job_no: hit[0]!.job_no ?? "" };
  const list = open.slice(0, 10).map((j) => `${j.job_no} (${[j.customer, `${num(j.qty)} to make`].filter(Boolean).join(", ")})`).join(", ");
  throw new ActionRefusal(`${want ? `${named!.trim()} is not an open job here.` : "More than one job is open here."} Say which job it is: ${list}${open.length > 10 ? ` and ${open.length - 10} more` : ""}.`);
}

/** A rework step on one job only; the recipe it is made to stays as it is, released or not. The step carries the
 *  report that asked for it, so asking again after a crash finds it; once it is worked, a new decision adds another. */
export async function reworkOnJob(db: Db, orgId: string, who: Who, job: PickedJob, step: OperationInput & { source_operation_id: string }): Promise<void> {
  await change(db, orgId, who, job.id, async (c) => {
    const row = await plannedRow(c.trx, job.id);
    const there = await c.trx.selectFrom("builds_operations").select("status").where("planned_id", "=", job.id).where("source_operation_id", "=", step.source_operation_id).execute();
    if (there.some((o) => o.status !== "done" && o.status !== "skipped")) return;
    if (!row || row.status !== "planned") throw new ActionRefusal(`${job.job_no} has closed, so no rework can go on it. Decide the report again.`);
    await appendStep(c, row, step);
  });
}

export interface StoppedTimer { job_id: string; job_no: string; operation: string; minutes: number }

/** A person went off the clock: every operation timer of theirs stops at that moment, and each says what it was.
 *  An operation nobody is left on is paused, so the floor never shows somebody working who has gone home. */
export async function stopWorkerTimers(db: Db, orgId: string, who: Who, workerId: string, at: Date): Promise<StoppedTimer[]> {
  const open = await db.selectFrom("builds_op_clocks").select("planned_id").distinct().where("worker_id", "=", workerId).where("stopped_at", "is", null).execute();
  const out: StoppedTimer[] = [];
  for (const { planned_id } of open) {
    await change(db, orgId, who, planned_id, async (c) => {
      const l = await load(c.trx, planned_id);
      if (!l) return;
      for (const op of l.ops) {
        const mine = op.working.some((w) => w.who === `worker:${workerId}`);
        if (!mine) continue;
        const before = op.minutes;
        await stopClocks(c, l, op, `worker:${workerId}`, at);
        out.push({ job_id: planned_id, job_no: l.row.job_no ?? "", operation: op.name, minutes: round3(op.minutes - before) });
        if (op.status === "doing" && !op.working.length) await setStatus(c, l, op, "paused", { kind: "paused", reason: "Clocked out", system: true });
        else await note(c, planned_id, { kind: "stopped", operationId: op.id, from: "doing", to: "doing", reason: "Clocked out", system: true });
      }
    });
  }
  return out;
}

export interface RunningStep { worker_id: string; job_id: string; job_no: string; operation: string; since: string }

/** Who has an operation running right now: one row per open timer a worker holds. */
export async function runningSteps(db: Db): Promise<RunningStep[]> {
  const rows = await db.selectFrom("builds_op_clocks as k")
    .innerJoin("builds_planned as p", "p.id", "k.planned_id").innerJoin("builds_operations as o", "o.id", "k.operation_id")
    .select(["k.worker_id as worker_id", "k.planned_id as job_id", "p.job_no as job_no", "o.name as operation", "k.started_at as since"])
    .where("k.stopped_at", "is", null).where("k.worker_id", "is not", null).orderBy("k.started_at", "desc").limit(500).execute(); // list-cap-ok: one row per running timer, which is bounded by the people on the floor
  return rows.map((r) => ({ worker_id: r.worker_id!, job_id: r.job_id, job_no: r.job_no ?? "", operation: r.operation, since: new Date(r.since).toISOString() }));
}

/** After a plan's quantity changed, or it was cancelled, by the schedule's own controls. */
export async function planChanged(db: Db, orgId: string, who: Who, jobId: string): Promise<void> {
  await change(db, orgId, who, jobId, async (c) => {
    const row = await plannedRow(c.trx, jobId);
    if (!row?.released_at) return;
    const l = (await load(c.trx, jobId))!;
    if (row.status === "cancelled") {
      for (const op of l.ops) if (op.working.length) await stopClocks(c, l, op);
      await note(c, jobId, { kind: "cancelled" });
      if (row.parent_id) await settle(c, row.parent_id);
      return;
    }
    for (const op of l.ops) {
      const f = l.flow[l.ops.indexOf(op)]!;
      if (op.status === "done" && f.available > 0) await setStatus(c, l, op, "ready", { kind: "state", system: true });
    }
    await settle(c, jobId);
  });
}

// ── reading the floor ──

export interface QueueRow {
  job_id: string;
  job_no: string;
  part: string;
  item_rev: string | null;
  customer: string | null;
  qty: number;
  due_date: string | null;
  priority: number;
  build_id: string;
  stopped?: JobStop | null;
  operation: JobOperation;
}

export interface FloorQueue {
  work_centres: string[];
  /** What every open job still asks of each work centre, setup and what is on its way included. */
  load: Array<{ work_centre: string; minutes: number; operations: number }>;
  items: QueueRow[];
}

/** What there is to do, in due-date order: ready and running work, then what is stopped, then what is on its way. */
export async function floorQueue(db: Db, f: { work_centre?: string | null; include_waiting?: boolean } = {}): Promise<FloorQueue> {
  const open = await db.selectFrom("builds_planned").select("id").where("status", "=", "planned").where("released_at", "is not", null)
    .orderBy(sql`due_date asc nulls last`).orderBy("priority", "desc").orderBy("released_at").execute();
  const centres = new Map<string, FloorQueue["load"][number]>();
  const items: QueueRow[] = [];
  const want = f.work_centre?.trim().toLowerCase();
  const loaded = await loadMany(db, open.map((o) => o.id));
  for (const { id } of open) {
    const l = loaded.get(id);
    if (!l) continue;
    const day = l.row.due_date as unknown;
    for (const op of l.ops) {
      const over = op.status === "done" || op.status === "skipped";
      if (op.work_centre) {
        const at = centres.get(op.work_centre.toLowerCase()) ?? { work_centre: op.work_centre, minutes: 0, operations: 0 };
        centres.set(op.work_centre.toLowerCase(), over ? at : { ...at, minutes: round3(at.minutes + op.minutes_left), operations: at.operations + 1 });
      }
      if (over) continue;
      if (want && op.work_centre?.toLowerCase() !== want) continue;
      if (op.status === "waiting" && !f.include_waiting) continue;
      items.push({ job_id: id, job_no: l.row.job_no ?? "", part: partOf(l), item_rev: l.row.item_rev, customer: l.row.customer, qty: num(l.row.qty), due_date: day instanceof Date ? localDay(day) : (l.row.due_date ?? null), priority: l.row.priority, build_id: l.row.build_id, operation: op });
    }
  }
  const rank: Record<string, number> = { doing: 0, ready: 1, paused: 1, blocked: 2, waiting: 3 };
  // The jobs are in due order already; a stable sort keeps it inside each group.
  items.sort((a, b) => rank[a.operation.status]! - rank[b.operation.status]!);
  const load = [...centres.values()].sort((a, b) => a.work_centre.localeCompare(b.work_centre));
  return { work_centres: load.map((c) => c.work_centre), load, items };
}

/** The queue for one person: what they are on, and what they hold the skill for. */
export async function queueFor(db: Db, orgId: string, who: Who, f: Parameters<typeof floorQueue>[1] = {}): Promise<FloorQueue> {
  const q = await floorQueue(db, f);
  if (!(await keepsWorkers(orgId))) return q;
  const holds = new Map<string, boolean>();
  for (const skill of new Set(q.items.map((i) => i.operation.required_skill).filter((s): s is string => !!s))) {
    const answer = await askSkill(orgId, who, skill);
    holds.set(skill, answer?.ok === true && answer.data?.allowed === true);
  }
  const key = whoKey(who);
  return { ...q, items: q.items.filter((i) => i.operation.working.some((w) => w.who === key) || !i.operation.required_skill || holds.get(i.operation.required_skill) === true) };
}

export interface JobEvent {
  id: string;
  kind: string;
  operation: string | null;
  from_status: string | null;
  to_status: string | null;
  quantity: string | null;
  reason: string | null;
  user_id: string | null;
  worker_id: string | null;
  worker_name: string | null;
  at: Date;
}

export async function jobHistory(db: Db, jobId: string): Promise<JobEvent[]> {
  return db.selectFrom("builds_job_events").leftJoin("builds_operations", "builds_operations.id", "builds_job_events.operation_id")
    .select(["builds_job_events.id as id", "builds_job_events.kind as kind", "builds_operations.name as operation", "from_status", "to_status", "quantity", "reason", "user_id", "worker_id", "worker_name", "at"])
    .where("builds_job_events.planned_id", "=", jobId).orderBy("at", "desc").orderBy("builds_job_events.id").limit(500).execute();
}

/** The sentence a report answers with. */
export function reportSentence(r: Report, op: { name: string }, job: Job): string {
  const said = [r.good ? `${r.good} good` : null, r.scrap ? `${r.scrap} scrap` : null, r.rework ? `${r.rework} to rework` : null].filter(Boolean).join(", ");
  const at = job.operations.findIndex((o) => o.name === op.name);
  const next = job.operations.slice(at + 1).find((o) => o.status !== "skipped");
  const tail = job.status === "done" ? ` ${job.job_no} is closed with ${countOf(job.made, "good piece")}.` : r.good && next ? ` ${next.name} has ${next.available} ready.` : "";
  return `${op.name} on ${job.job_no}: ${said}.${tail}`;
}

export async function setJobOutsideCost(db: Db, orgId: string, who: Who, jobId: string, cost: number, expected?: number | null): Promise<{ job: string; cost: number; previous: number }> {
  if (!Number.isFinite(cost) || cost < 0) throw new ActionRefusal("Outside work costs zero or more.");
  return change(db, orgId, who, jobId, async (c) => {
    const row = await plannedRow(c.trx, jobId);
    if (!row?.released_at) throw new ActionRefusal("Choose a released floor job.");
    if (expected != null && Number(row.outside_cost) !== expected) throw new ActionRefusal("Outside work was changed since. Read its cost before changing it again.");
    await c.trx.updateTable("builds_planned").set({ outside_cost: String(cost) }).where("id", "=", jobId).execute();
    await note(c, jobId, { kind: "outside_cost", reason: "Outside work cost recorded" });
    return { job: jobId, cost, previous: Number(row.outside_cost) };
  });
}

export async function cancelFloorJob(db: Db, orgId: string, who: Who, jobId: string, patch: Record<string, unknown>): Promise<void> {
  await change(db, orgId, who, jobId, async (c) => {
    const l = await openJob(c, jobId);
    if (l.children.some((child) => child.status === "planned")) throw new ActionRefusal("This job has portions still open. Finish or cancel them first.");
    for (const op of l.ops) await stopClocks(c, l, op);
    await c.trx.updateTable("builds_planned").set({ ...patch, status: "cancelled", updated_at: new Date() }).where("id", "=", jobId).execute();
    await note(c, jobId, { kind: "cancelled" });
    if (l.row.parent_id) await settle(c, l.row.parent_id);
  });
}
