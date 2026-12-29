import { eventTransaction, keepEvent } from "@cobblr/platform-contract/event-outbox";
// What a person changes inside a build: its components, its steps (the
// routing), what is logged at a step, and its planned runs. One body each,
// shared by the HTTP routes (builds.ts) and the record actions on a build
// (the *-action.ts files beside this), so a press and an assistant's call
// cannot mean two different things.

import { refuseProductionStop } from "../production-stops.js";
import { platform, ActionRefusal } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "../db.js";
import { sql } from "kysely";
import { mayStartWork, type StartKnowing } from "./stops.js";
import { cancelFloorJob, planChanged, stepAddedToBuild } from "../jobs.js";

import { recipesInUse, refuseIfLocked, refuseUnlessInUse, revisionOf } from "../revisions.js";
import { releaseDue } from "../release-changes.js";

type Db = Kysely<BuildsDB>;

export interface ComponentInput {
  part_id?: string;
  sub_assembly_build_id?: string;
  quantity: number;
  optional?: boolean;
  use_stock?: boolean;
  /** A part line: back to stock when a print is scrapped after it ran (#8758). */
  recoverable?: boolean;
  notes?: string | null;
}

/** Whether `from` holds `target` anywhere below it. */
async function holds(db: Db, from: string, target: string): Promise<boolean> {
  const seen = new Set<string>();
  for (let next = [from]; next.length; ) {
    next = next.filter((id) => !seen.has(id));
    if (!next.length) return false;
    for (const id of next) seen.add(id);
    const lines = await db.selectFrom("builds_components").select("sub_assembly_build_id").where("build_id", "in", next).where("sub_assembly_build_id", "is not", null).execute();
    next = lines.map((l) => l.sub_assembly_build_id!);
    if (next.includes(target)) return true;
  }
  return false;
}

/** Add a component, refusing a build that would contain itself, directly or
 *  through another: the engine skips a loop, so a build in one takes less than
 *  its list says, and nothing says so. */
export async function addComponent(db: Db, orgId: string, buildId: string, c: ComponentInput) {
  // The loop check and the insert under one lock: two people adding the frame
  // to the wheel and the wheel to the frame at once each passed the check
  // (the other had not landed), both were saved, and each build was made with
  // the other, taking less stock than its list says, silently (#4115). The
  // same lock a folder move takes for the same reason. Only a sub-assembly
  // can make a loop, so only one waits for it.
  if (!c.sub_assembly_build_id) return addComponentIn(db, orgId, buildId, c);
  const locked = async (trx: Db) => {
    await sql`select pg_advisory_xact_lock(hashtext('builds_components.sub_assembly'))`.execute(trx);
    return addComponentIn(trx, orgId, buildId, c);
  };
  return db.isTransaction ? locked(db) : db.transaction().execute(locked);
}

async function addComponentIn(db: Db, orgId: string, buildId: string, c: ComponentInput) {
  const build = await db.selectFrom("builds_builds").select(["id"]).where("id", "=", buildId).executeTakeFirst();
  if (!build) throw new ActionRefusal("That build is not here.");
  await refuseIfLocked(db, buildId);
  if (c.sub_assembly_build_id) {
    const of = await revisionOf(db, c.sub_assembly_build_id);
    if (of && of.status !== "released") {
      const now = of.status === "obsolete" ? (await recipesInUse(db, [c.sub_assembly_build_id])).get(c.sub_assembly_build_id) : undefined;
      if (!now) throw new ActionRefusal(`Revision ${of.rev} of ${of.part_name} is not released, so nothing can be made with it yet. Use the revision in use; this build takes the new one when it is released.`);
      c = { ...c, sub_assembly_build_id: now };
    }
  }
  if (c.sub_assembly_build_id) {
    if (c.sub_assembly_build_id === buildId) throw new ActionRefusal("A build can't be its own sub-assembly.");
    const sub = await db.selectFrom("builds_builds").select(["id", "name"]).where("id", "=", c.sub_assembly_build_id).executeTakeFirst();
    if (!sub) throw new ActionRefusal("That sub-assembly build is not here.");
    if (await holds(db, sub.id, buildId)) throw new ActionRefusal(`${sub.name} is already made with this build, so it can't be part of it.`);
  }
  if (c.part_id && !(await platform().entities.lookup(orgId, "inventory:part", c.part_id))) throw new ActionRefusal("That part is not here.");
  return db
    .insertInto("builds_components")
    .values({
      build_id: buildId,
      part_id: c.part_id ?? null,
      sub_assembly_build_id: c.sub_assembly_build_id ?? null,
      quantity: String(c.quantity),
      optional: c.optional ?? false,
      use_stock: c.use_stock ?? true,
      recoverable: c.recoverable ?? false,
      notes: c.notes ?? null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function removeComponent(db: Db, buildId: string, componentId: string) {
  await refuseIfLocked(db, buildId);
  return (await db.deleteFrom("builds_components").where("id", "=", componentId).where("build_id", "=", buildId).returningAll().executeTakeFirst()) ?? null;
}

export interface StepInput {
  name: string;
  description?: string | null;
  est_minutes?: number | null;
  /** Minutes to set the step up once, beside est_minutes for each piece. */
  setup_minutes?: number | null;
  /** Where it is done, by name: what a job's operation is queued under. */
  work_centre?: string | null;
  /** A skill or certificate whoever starts it must hold. */
  required_skill?: string | null;
  resource_module?: string | null;
  resource_type?: string | null;
  resource_id?: string | null;
}

/** Append a step at the end of the routing. */
export async function addStep(db: Db, orgId: string, buildId: string, s: StepInput) {
  await refuseIfLocked(db, buildId);
  const max = await db
    .selectFrom("builds_operations")
    .select(({ fn }) => [fn.max<number>("seq").as("m")])
    .where("build_id", "=", buildId)
    .where("planned_id", "is", null)
    .executeTakeFirst();
  const row = await eventTransaction(orgId, db, async trx => {
    const row = await trx
      .insertInto("builds_operations")
      .values({
        build_id: buildId,
        seq: (Number(max?.m) || 0) + 1,
        name: s.name.trim(),
        description: s.description ?? null,
        est_minutes: s.est_minutes != null ? String(s.est_minutes) : null,
        setup_minutes: s.setup_minutes != null ? String(s.setup_minutes) : null,
        work_centre: s.work_centre?.trim() || null,
        required_skill: s.required_skill?.trim() || null,
        resource_module: s.resource_module ?? null,
        resource_type: s.resource_type ?? null,
        resource_id: s.resource_id ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await keepEvent(trx, `builds:${buildId}`, "builds.operation.created", { orgId, buildId, operationId: row.id, name: row.name });
    return row;
  });
  await stepAddedToBuild(db, orgId, { userId: null }, buildId, { name: row.name, description: row.description, est_minutes: s.est_minutes ?? null, setup_minutes: s.setup_minutes ?? null, work_centre: row.work_centre, required_skill: row.required_skill, resource_module: row.resource_module, resource_type: row.resource_type, resource_id: row.resource_id, source_operation_id: row.id });
  return row;
}

export interface StepChange {
  name?: string;
  description?: string | null;
  status?: "todo" | "doing" | "done" | "skipped";
  seq?: number;
  est_minutes?: number | null;
  setup_minutes?: number | null;
  work_centre?: string | null;
  required_skill?: string | null;
  resource_module?: string | null;
  resource_type?: string | null;
  resource_id?: string | null;
  notes?: string | null;
}

/** Change a step; a step crossing into done fires the wireable event, and one crossing into doing is a START:
 *  it is refused on a job a person stopped, and on a machine with an open problem unless the caller knows. */
export async function changeStep(db: Db, orgId: string, buildId: string, opId: string, c: StepChange, knowing?: StartKnowing) {
  const before = await db.selectFrom("builds_operations").selectAll().where("id", "=", opId).where("build_id", "=", buildId).where("planned_id", "is", null).executeTakeFirst();
  if (!before) return null;
  if ((c.status === "doing" || c.status === "done") && before.status !== "doing" && before.status !== "done") {
    const module = c.resource_module !== undefined ? c.resource_module : before.resource_module;
    const type = c.resource_type !== undefined ? c.resource_type : before.resource_type;
    const id = c.resource_id !== undefined ? c.resource_id : before.resource_id;
    await mayStartWork(orgId, buildId, { resources: module && type && id ? [{ kind: `${module}:${type}`, id }] : [], db, what: `started the step ${before.name}`, knowing });
  }
  if (c.status && c.status !== before.status && (c.status === "doing" || (c.status === "done" && before.status !== "doing"))) await refuseProductionStop(orgId, [{ kind: "builds:build", id: buildId }, { kind: "builds:operation", id: opId }]);
  // Where a step has got to and its shop note move on any revision; the step itself is the recipe.
  const { status: _status, notes: _notes, ...recipe } = c;
  if (Object.values(recipe).some((v) => v !== undefined)) await refuseIfLocked(db, buildId);
  const patch: Record<string, unknown> = { updated_at: new Date() };
  if (c.name !== undefined) patch.name = c.name.trim();
  if (c.description !== undefined) patch.description = c.description;
  if (c.status !== undefined) patch.status = c.status;
  if (c.seq !== undefined) patch.seq = c.seq;
  if (c.est_minutes !== undefined) patch.est_minutes = c.est_minutes != null ? String(c.est_minutes) : null;
  if (c.setup_minutes !== undefined) patch.setup_minutes = c.setup_minutes != null ? String(c.setup_minutes) : null;
  if (c.work_centre !== undefined) patch.work_centre = c.work_centre?.trim() || null;
  if (c.required_skill !== undefined) patch.required_skill = c.required_skill?.trim() || null;
  if (c.resource_module !== undefined) patch.resource_module = c.resource_module;
  if (c.resource_type !== undefined) patch.resource_type = c.resource_type;
  if (c.resource_id !== undefined) patch.resource_id = c.resource_id;
  if (c.notes !== undefined) patch.notes = c.notes;
  const row = await eventTransaction(orgId, db, async trx => {
    const current = await trx.selectFrom("builds_operations").select("status").where("id", "=", opId).where("build_id", "=", buildId).where("planned_id", "is", null).forUpdate().executeTakeFirstOrThrow();
    const row = await trx.updateTable("builds_operations").set(patch).where("id", "=", opId).where("build_id", "=", buildId).returningAll().executeTakeFirstOrThrow();
    if (c.status === "done" && current.status !== "done") {
      await keepEvent(trx, `builds:${buildId}`, "builds.operation.completed", { orgId, buildId, operationId: opId, name: row.name });
    }
    return row;
  });
  return { before, row };
}

export async function removeStep(db: Db, buildId: string, opId: string) {
  await refuseIfLocked(db, buildId);
  return (await db.deleteFrom("builds_operations").where("id", "=", opId).where("build_id", "=", buildId).where("planned_id", "is", null).returning(["id", "name"]).executeTakeFirst()) ?? null;
}

export async function logStepTime(
  db: Db,
  orgId: string,
  buildId: string,
  op: { id: string },
  t: { kind?: "labor" | "machine" | "setup"; minutes: number; notes?: string | null },
  userId: string | null,
) {
  const row = await eventTransaction(orgId, db, async trx => {
    const row = await trx
      .insertInto("builds_op_time")
      .values({ operation_id: op.id, build_id: buildId, kind: t.kind ?? "labor", minutes: String(t.minutes), notes: t.notes ?? null, logged_by: userId })
      .returningAll()
      .executeTakeFirstOrThrow();
    await keepEvent(trx, `builds:${buildId}`, "builds.operation.time_logged", { orgId, buildId, operationId: op.id, kind: row.kind, minutes: Number(row.minutes) || 0 });
    return row;
  });
  return row;
}

export async function logStepCount(
  db: Db,
  orgId: string,
  buildId: string,
  op: { id: string; name: string },
  q: { kind: "good" | "scrap" | "rework"; quantity: number; reason?: string | null },
  userId: string | null,
) {
  const row = await eventTransaction(orgId, db, async trx => {
    const row = await trx
      .insertInto("builds_op_qty")
      .values({ operation_id: op.id, build_id: buildId, kind: q.kind, quantity: String(q.quantity), reason: q.reason ?? null, logged_by: userId })
      .returningAll()
      .executeTakeFirstOrThrow();
    // Scrap is the wireable signal (e.g. → a notification, or a quality log later).
    if (row.kind === "scrap") {
      await keepEvent(trx, `builds:${buildId}`, "builds.operation.scrapped", { orgId, buildId, operationId: op.id, operationName: op.name, quantity: Number(row.quantity) || 0, reason: row.reason });
    }
    return row;
  });
  return row;
}

export interface PlanInput {
  qty?: number;
  due_date?: string | null;
  priority?: number;
  resource_label?: string | null;
  notes?: string | null;
}

/** Plan a run of a build; a board revision plans through its assembly work order. */
export async function addPlannedBuild(db: Db, orgId: string, buildId: string, p: PlanInput) {
  const build = await db.selectFrom("builds_builds").select(["id", "metadata"]).where("id", "=", buildId).executeTakeFirst();
  if (!build) throw new ActionRefusal("That build is not here.");
  if ((build.metadata as { assembly?: unknown } | null)?.assembly) throw new ActionRefusal("Use the assembly work order action for a board revision.");
  await releaseDue(db, orgId);
  await refuseUnlessInUse(db, buildId, { planning: true });
  const row = await eventTransaction(orgId, db, async trx => {
    const row = await trx
      .insertInto("builds_planned")
      .values({ build_id: buildId, qty: String(p.qty ?? 1), due_date: p.due_date ?? null, priority: p.priority ?? 0, resource_label: p.resource_label ?? null, notes: p.notes ?? null })
      .returningAll()
      .executeTakeFirstOrThrow();
    await keepEvent(trx, `builds:${buildId}`, "builds.planned.created", { orgId, plannedId: row.id, buildId: row.build_id });
    return row;
  });
  return row;
}

export interface PlanChange extends PlanInput {
  status?: "planned" | "done" | "cancelled";
}

export async function changePlan(db: Db, orgId: string, plannedId: string, c: PlanChange, userId: string | null = null) {
  const before = await db.selectFrom("builds_planned").selectAll().where("id", "=", plannedId).executeTakeFirst();
  if (!before) return null;
  if (c.status === before.status && Object.keys(c).length === 1) return { before, row: before };
  if (before.assembly) throw new ActionRefusal("Change this order through its assembly workflow.");
  if (before.released_at) {
    if (c.status === "done" && before.status !== "done") throw new ActionRefusal(`${before.job_no} is on the floor: it closes when its last operation is done, or close it short with a reason.`);
    if (before.status === "done" && (c.qty !== undefined || c.status !== undefined)) throw new ActionRefusal(`${before.job_no} is closed.`);
    if (c.status === "planned" && before.status === "cancelled" && before.parent_id && (await db.selectFrom("builds_planned").select("status").where("id", "=", before.parent_id).executeTakeFirst())?.status !== "planned") throw new ActionRefusal("The job this was split from is no longer open.");
    if (c.qty !== undefined && before.parent_id && c.qty !== Number(before.qty)) throw new ActionRefusal("A portion keeps the quantity it was split off with.");
    if (c.status === "cancelled" && (await db.selectFrom("builds_planned").select("id").where("parent_id", "=", plannedId).where("status", "=", "planned").executeTakeFirst())) throw new ActionRefusal(`${before.job_no} has portions still open. Finish or cancel them first.`);
  }
  const patch: Record<string, unknown> = { updated_at: new Date() };
  if (c.qty !== undefined) patch.qty = String(c.qty);
  if (c.due_date !== undefined) patch.due_date = c.due_date;
  if (c.priority !== undefined) patch.priority = c.priority;
  if (c.resource_label !== undefined) patch.resource_label = c.resource_label;
  if (c.status !== undefined) patch.status = c.status;
  if (c.notes !== undefined) patch.notes = c.notes;
  if (before.released_at && c.status === "cancelled") {
    await cancelFloorJob(db, orgId, { userId }, plannedId, patch);
    const row = await db.selectFrom("builds_planned").selectAll().where("id", "=", plannedId).executeTakeFirstOrThrow();
    return { before, row };
  }
  const row = await eventTransaction(orgId, db, async trx => {
    const current = await trx.selectFrom("builds_planned").select(["status", "released_at"]).where("id", "=", plannedId).forUpdate().executeTakeFirstOrThrow();
    if (!!current.released_at !== !!before.released_at) throw new ActionRefusal("The job's release changed while you were editing it. Read it again before changing its plan.");
    if (current.released_at && c.status === "done" && current.status !== "done") throw new ActionRefusal(`${before.job_no} is on the floor: it closes when its last operation is done, or close it short with a reason.`);
    const row = await trx.updateTable("builds_planned").set(patch).where("id", "=", plannedId).returningAll().executeTakeFirstOrThrow();
    if (c.status === "done" && current.status !== "done") {
      await keepEvent(trx, `builds:${before.build_id}`, "builds.planned.completed", { orgId, plannedId: row.id, buildId: row.build_id });
    }
    return row;
  });
  // A job's operations follow its quantity, and a cancelled one stops its clocks.
  if (before.released_at && (c.qty !== undefined || c.status !== undefined)) await planChanged(db, orgId, { userId }, plannedId);
  return { before, row };
}

export interface JobChange {
  customer?: string | null;
  customer_po?: string | null;
  part_label?: string | null;
  spec?: string | null;
  notes?: string | null;
  qty?: number;
  due_date?: string | null;
  priority?: number;
  metadata?: Record<string, unknown>;
}

/** Correct a job's own words, its quantity or its dates. A closed job's quantity stands. */
export async function changeJob(db: Db, orgId: string, jobId: string, c: JobChange, userId: string | null): Promise<boolean> {
  const { qty, due_date, priority, notes, metadata, ...words } = c;
  const row = await db.selectFrom("builds_planned").select(["id", "released_at"]).where("id", "=", jobId).executeTakeFirst();
  if (!row?.released_at) return false;
  // The quantity first: it is the one that can be refused.
  if (qty !== undefined || due_date !== undefined || priority !== undefined || notes !== undefined) await changePlan(db, orgId, jobId, { qty, due_date, priority, notes }, userId);
  const set = Object.fromEntries(Object.entries(words).filter(([, v]) => v !== undefined));
  if (Object.keys(set).length || metadata !== undefined) {
    await platform().activity.transaction(orgId, db, async (trx, log) => {
      const before = await trx.selectFrom("builds_planned").select(["customer", "customer_po", "part_label", "spec"]).where("id", "=", jobId).executeTakeFirst();
      await trx.updateTable("builds_planned").set({ ...set, ...(metadata !== undefined ? { metadata: platform().db.mergeJsonb("metadata", metadata) as never } : {}), updated_at: new Date() }).where("id", "=", jobId).execute();
      await log({ orgId, userId, action: "job_updated", ref: { module: "builds", entityType: "job", entityId: jobId }, diff: { ...set, ...(metadata !== undefined ? { metadata } : {}) }, before });
    });
  }
  return true;
}

export async function removePlan(db: Db, plannedId: string) {
  const row = await db.selectFrom("builds_planned").select(["id", "assembly", "job_no", "released_at"]).where("id", "=", plannedId).executeTakeFirst();
  if (row?.released_at) throw new ActionRefusal(`${row.job_no} is on the floor and keeps its history. Cancel it instead.`);
  if (row?.assembly) throw new ActionRefusal("Cancel this order through its assembly workflow to release the kit.");
  await db.deleteFrom("builds_planned").where("id", "=", plannedId).execute();
  return !!row;
}

// ── finding what a person named, inside one build ──

export async function findStep(db: Db, buildId: string, named: unknown) {
  const want = typeof named === "string" ? named.trim() : "";
  const steps = await db.selectFrom("builds_operations").select(["id", "name", "seq", "status", "est_minutes", "notes"]).where("build_id", "=", buildId).where("planned_id", "is", null).orderBy("seq").execute();
  if (!want) return { error: steps.length ? `Say which step: ${steps.map((s) => s.name).join(", ")}.` : "This build has no steps yet." };
  const hit = steps.filter((s) => s.id === want || s.name.toLowerCase() === want.toLowerCase());
  if (hit.length === 1) return hit[0]!;
  if (hit.length > 1) return { error: `More than one step is called "${want}"; say which by its id.` };
  return { error: steps.length ? `No step called "${want}". The steps are ${steps.map((s) => s.name).join(", ")}.` : "This build has no steps yet." };
}

export async function findPlan(db: Db, buildId: string, named: unknown) {
  const want = typeof named === "string" ? named.trim() : "";
  const open = await db.selectFrom("builds_planned").selectAll().where("build_id", "=", buildId).orderBy("created_at").execute();
  if (want) {
    const hit = open.find((p) => p.id === want);
    return hit ?? { error: "That planned run is not on this build." };
  }
  const planned = open.filter((p) => p.status === "planned");
  if (planned.length === 1) return planned[0]!;
  return { error: planned.length ? "This build has more than one planned run; say which by its id." : "This build has no planned run." };
}

/** The record an undo step runs on: the same build the action ran on. */
export function onBuild(uctx: { entity?: { kind: string; id: string } }): { entity_kind?: string; entity_id?: string } {
  return uctx.entity ? { entity_kind: uctx.entity.kind, entity_id: uctx.entity.id } : {};
}
