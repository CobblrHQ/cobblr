import { optionalUuid } from "@cobblr/platform-contract/optional-fields";
import { registerUndoOrderWorkAction } from "./undo-order-work-action.js";
import { registerLaunchOrderWorkAction } from "./launch-order-work-action.js";
// builds action handlers. `builds.build-one` is the userInvokable + wire target
// that records building N of a build: decrement each component from inventory
// stock (via inventory:adjust-stock), log a run, and — if the build has an
// output part — increment it, unless a fabrication job defers that to its good
// verdict (`builds.credit-output`). The consume math lives in build-engine.ts (shared
// with the route). Reads inventory ONLY through the platform — no joins.

import { startRefusal } from "../on-hold.js";
import { refuseProductionStop } from "../production-stops.js";
import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { isActionRefusal, platform } from "@cobblr/platform-contract";
import type { BuildsDB } from "../db.js";
import { explodeLeafComponents, planBuild, planLines, withoutCost, withoutParts } from "../build-engine.js";
import { finishRunNow, openRun, reverseRun, reversalOf, reversedSoFar, finishReversalNow, runToReverse } from "../run-receipts.js";
import { closeFilledWorkOrders, madeByWorkOrder } from "../work-orders.js";
import { buildUndoStep } from "../build-undo.js";
import { moveStock, outputPartIsHere, OUTPUT_PART_GONE } from "./stock-moves.js";
import { mayStartWork } from "./stops.js";
import { recipesInUse, refuseUnlessInUse } from "../revisions.js";
import { releaseDue } from "../release-changes.js";

let registered = false;

interface BuildOneArgs {
  planned_id?: string;
  build_id?: string;
  qty?: number;
  /** The run an Undo takes back (builds.reverse-one). */
  run_id?: string;
}

export function registerBuildsActionHandlers(): void {
  registerUndos();
  if (registered) return;
  registered = true;
  registerLaunchOrderWorkAction();
  registerUndoOrderWorkAction();

  platform().actions.registerRecordCheck("builds:build-one", ({ orgId, entity }) => startRefusal(orgId, entity.id));
  platform().actions.registerHandler("builds.build-one", async (ctx) => {
    const args = (ctx.args as BuildOneArgs | null) ?? {};
    const planned = optionalUuid().safeParse(args.planned_id);
    if (!planned.success) return { ok: false, error: "Choose the floor job for this material run." };
    // When fired by a wire (e.g. digifab.job.build_committed on send), the build
    // + qty ride on the event payload — same fallback as machines:record-usage.
    const ev = (ctx.event?.payload ?? {}) as { buildId?: string; qty?: number; outputOnGood?: boolean; measuredParts?: unknown };
    // A fabrication job defers the output to its good verdict (#4050): the
    // components are used now, the parts count as made when they are judged
    // good (builds.credit-output), so a failed print never adds stock.
    const deferOutput = ev.outputOnGood === true;
    // Build id: explicit arg, else the wired event, else the entity the action
    // runs on (target='self').
    const buildId =
      args.build_id?.trim() ||
      ev.buildId?.trim() ||
      (ctx.entity?.kind === "builds:build" ? ctx.entity.id : undefined);
    if (!buildId) return { ok: false, skipped: "no build_id" };
    const qty = Math.max(1, Math.floor(Number(args.qty ?? ev.qty ?? 1)) || 1);

    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    const build = await db
      .selectFrom("builds_builds")
      .selectAll()
      .where("id", "=", buildId)
      .executeTakeFirst();
    if (!build) return { ok: false, skipped: "build not found" };
    if ((build.metadata as { assembly?: unknown } | null)?.assembly) return { ok: false, error: "Use this board revision’s assembly work order to record production." };
    // A job a person stopped cannot be built from any door: the assistant, an automation, a wire (stops.ts).
    try {
      await mayStartWork(ctx.orgId, buildId, { db, what: "built it" });
    } catch (e) {
      if (isActionRefusal(e)) return { ok: false, error: e.message };
      throw e;
    }
    // A person starts work on the revision in use. A machine says what it made,
    // whatever was released since its file was cut: the run keeps that revision.
    if (ctx.event?.trigger_type !== "event") {
      await releaseDue(db, ctx.orgId);
      await refuseUnlessInUse(db, buildId);
    }
    if (build.output_part_id && !deferOutput && !(await outputPartIsHere(ctx.orgId, build.output_part_id))) return { ok: false, error: OUTPUT_PART_GONE };

    // Stocked sub-assemblies first, the rest exploded down to leaf parts; consume both.
    // A print's measured spool is charged by the print; its recipe line is not charged again (#8757).
    const measured = new Set(Array.isArray(ev.measuredParts) ? ev.measuredParts.filter((p): p is string => typeof p === "string") : []);
    if (ctx.event?.trigger_type !== "event") await refuseProductionStop(ctx.orgId, [{ kind: "builds:build", id: buildId }]);
    const plan = withoutParts(await planBuild(ctx.orgId, buildId, qty), measured);

    const outputQty = (Number(build.output_qty) || 1) * qty;
    // Written down before inventory is asked for anything: a restart from here
    // on finds a run that says what was asked, and finishes or releases it.
    let runId: string;
    let done: Awaited<ReturnType<typeof finishRunNow>>;
    try {
      runId = await openRun(db, ctx.orgId, buildId, {
        plan, userId: ctx.userId, at: ctx.event?.timestamp ?? new Date().toISOString(), viaWire: ctx.event?.trigger_type === "event",
        plannedId: planned.data ?? null, inputLots: {}, outputSerial: null, outputPartId: build.output_part_id ?? null, outputQty, deferOutput, qty,
      });
      done = await finishRunNow(db, ctx.orgId, runId);
    } catch (e) {
      if (isActionRefusal(e)) return { ok: false, error: e.message };
      throw e;
    }
    const { consumed, outputNotAdded } = done;
    const lines = planLines(plan);
    return {
      ok: true,
      runId,
      buildId,
      qtyBuilt: qty,
      consumed: withoutCost(consumed),
      outputDeferred: deferOutput,
      ...(lines.length ? { summary: `Built ${qty} ${build.name}. ${lines.join("; ")}.` } : {}),
      ...(outputNotAdded ? { outputNotAdded, summary: `Built ${qty} ${build.name}, and what it made was not added to stock: ${outputNotAdded}` } : {}),
    };
  });

  // The output leg of a deferred build-one: N builds came out good, so their
  // output counts as made. Fired by the seeded digifab.job.build_output wire
  // when a plate is judged good; not user-invokable.
  platform().actions.registerHandler("builds.credit-output", async (ctx) => {
    const args = (ctx.args as BuildOneArgs | null) ?? {};
    const ev = (ctx.event?.payload ?? {}) as { buildId?: string; qty?: number; jobId?: string };
    const buildId =
      args.build_id?.trim() ||
      ev.buildId?.trim() ||
      (ctx.entity?.kind === "builds:build" ? ctx.entity.id : undefined);
    if (!buildId) return { ok: false, skipped: "no build_id" };
    const qty = Math.max(1, Math.floor(Number(args.qty ?? ev.qty ?? 1)) || 1);
    // A job's output is credited once, however often digifab asks (a retried
    // verdict, its sweep): the credit is keyed to the job, and once applied
    // (or found applied) builds says so, which is what stamps the job.
    const jobId = typeof ev.jobId === "string" && ev.jobId ? ev.jobId : undefined;
    // event-loss-ok: The pending-output sweep asks again until this acknowledgement arrives, and the build credit is deduplicated by job.
    const credited = async (made: number) => { if (jobId) await platform().events.emit("builds.output.credited", { orgId: ctx.orgId, jobId, buildId, made }); };

    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    const build = await db.selectFrom("builds_builds").selectAll().where("id", "=", buildId).executeTakeFirst();
    if (!build) return { ok: false, skipped: "build not found" };
    if (!build.output_part_id) { await credited(0); return { ok: true, skipped: "the build has no output part" }; }

    const made = (Number(build.output_qty) || 1) * qty;
    const res = await moveStock({
      orgId: ctx.orgId,
      userId: ctx.userId,
      partId: build.output_part_id,
      delta: made,
      reason: `build-output:${buildId}`,
      event: "builds.build.completed",
      at: ctx.event?.timestamp,
      // A job's credit is keyed to the job; a credit asked with no job has no earlier ask to repeat.
      key: jobId ? { once: true, sourceKind: "digifab:job-output", sourceId: jobId } : { operationId: randomUUID() },
    });
    if (!res.ok) return { ok: false, error: res.error };
    await credited(made);
    return { ok: true, buildId, made };
  });

  // The quality leg (#4053): a judged print writes its good and scrap into the
  // build's quantity log, so "9 good, 1 scrap" on the plate is the same record
  // the build's yield and its work orders read. Fired by the seeded
  // digifab.job.outcome wire for every judged job; a job with no build is
  // skipped. Counts once per job: the (source_job_id, kind) index refuses a
  // second row, and ON CONFLICT turns a re-delivered verdict into a no-op.
  platform().actions.registerHandler("builds.record-yield", async (ctx) => {
    const ev = (ctx.event?.payload ?? {}) as {
      jobId?: string;
      buildId?: string | null;
      goodQty?: number;
      scrapQty?: number;
      source?: string;
    };
    const buildId = ev.buildId?.trim();
    const jobId = ev.jobId?.trim();
    if (!buildId || !jobId) return { ok: true, skipped: "not a print that makes a build" };
    const good = Math.max(0, Math.floor(Number(ev.goodQty) || 0));
    const scrap = Math.max(0, Math.floor(Number(ev.scrapQty) || 0));
    if (good === 0 && scrap === 0) return { ok: true, skipped: "nothing counted" };

    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    const build = await db.selectFrom("builds_builds").select(["id"]).where("id", "=", buildId).executeTakeFirst();
    if (!build) return { ok: false, skipped: "build not found" };

    const reason = ev.source ? `print verdict (${ev.source})` : "print verdict";
    const rows = [
      ...(good > 0 ? [{ kind: "good", quantity: String(good) }] : []),
      ...(scrap > 0 ? [{ kind: "scrap", quantity: String(scrap) }] : []),
    ].map((r) => ({ ...r, build_id: buildId, operation_id: null, source_job_id: jobId, reason, logged_by: ctx.userId ?? null }));
    const inserted = await db
      .insertInto("builds_op_qty")
      .values(rows)
      .onConflict((oc) => oc.columns(["source_job_id", "kind"]).where("source_job_id", "is not", null).doNothing())
      .returning(["kind"])
      .execute();
    // Good parts that went in may fill a work order: close each one that has
    // now been handed its full qty (work-orders.ts, oldest first).
    if (inserted.some((r) => r.kind === "good")) await closeFilledWorkOrders(db, ctx.orgId, buildId);
    // Only a row that went in speaks: a re-delivered verdict is silent.
    if (inserted.some((r) => r.kind === "scrap")) {
      // event-loss-ok: The recipe, schedule and counts are stored and execution reads them directly; this optional planning notice does not move stock or record time.
      await platform().events.emit("builds.operation.scrapped", {
        orgId: ctx.orgId,
        buildId,
        operationId: null,
        operationName: "print",
        quantity: scrap,
        reason,
      });
    }
    return { ok: true, buildId, good, scrap };
  });

  // A work order for a part, made for a record in another module (a sales
  // order): plan the build that produces the part. The caller names the part,
  // never a build, because which build makes what is this module's knowledge.
  // One open work order per (source, build): asking again sets its qty.
  platform().actions.registerHandler("builds.plan-for", async (ctx) => {
    const a = (ctx.args ?? {}) as { part_id?: string; qty?: number; source_kind?: string; source_id?: string; due_date?: string | null };
    const partId = String(a.part_id ?? "").trim();
    const qty = Math.floor(Number(a.qty));
    if (!partId || !(qty > 0)) return { ok: false, error: "Name the part and how many to make." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    await releaseDue(db, ctx.orgId);
    const builds = await db
      .selectFrom("builds_builds")
      .leftJoin("builds_item_revisions as r", "r.id", "builds_builds.item_revision_id")
      .select(["builds_builds.id as id", "builds_builds.name as name", "builds_builds.metadata as metadata"])
      .where("builds_builds.output_part_id", "=", partId)
      // Of a part under revision control, only the revision in use is made.
      .where((eb) => eb.or([eb("r.id", "is", null), eb("r.status", "=", "released")]))
      // A routing planned for one job is not the part's own recipe.
      .where(sql<boolean>`builds_builds.metadata -> 'made_for' is null`)
      .orderBy("builds_builds.updated_at", "desc")
      .execute();
    if (builds.length === 0) {
      const part = await platform().entities.lookup(ctx.orgId, "inventory:part", partId).catch(() => null);
      return { ok: false, code: "no_build", error: `Nothing is set up to make ${part?.title ?? "this part"} yet. Add a build that makes it, then make it from here.` };
    }
    const build = builds[0]!;
    if ((build.metadata as { assembly?: unknown } | null)?.assembly) return { ok: false, error: "Create this board revision through the assembly work order workflow." };
    const sourceKind = a.source_kind?.trim() || null;
    const sourceId = a.source_id?.trim() || null;
    const planned = await db.transaction().execute(async trx => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${build.id}, 0))`.execute(trx);
      await trx.selectFrom("builds_builds").select("id").where("id", "=", build.id).forNoKeyUpdate().executeTakeFirstOrThrow();
      if (sourceKind && sourceId) {
        const keyed = await trx.selectFrom("builds_planned").innerJoin("builds_builds as b", "b.id", "builds_planned.build_id").select("builds_planned.id").where("b.output_part_id", "=", partId).where("builds_planned.source_kind", "=", sourceKind).where("builds_planned.source_id", "=", sourceId).where("builds_planned.launch_key", "is not", null).where("builds_planned.status", "!=", "cancelled").executeTakeFirst();
        if (keyed) return { error: "This order already has separate jobs for its lines. Adjust those jobs instead of replacing their combined total." };
      }
      const open = sourceKind && sourceId
        ? await trx
            .selectFrom("builds_planned")
            .innerJoin("builds_builds as b", "b.id", "builds_planned.build_id")
            .select(["builds_planned.id as id", "builds_planned.build_id as build_id"])
            // By what it makes: a job begun on the last revision is still this record's job.
            .where("b.output_part_id", "=", partId)
            .where("builds_planned.source_kind", "=", sourceKind)
            .where("builds_planned.source_id", "=", sourceId)
            .where("builds_planned.status", "=", "planned")
            .orderBy("builds_planned.created_at", "desc")
            .executeTakeFirst()
        : undefined;
      let plannedId: string;
      if (open) {
        await trx.updateTable("builds_planned").set({ qty: String(qty), updated_at: new Date() }).where("id", "=", open.id).execute();
        plannedId = open.id;
      } else {
        const row = await trx
          .insertInto("builds_planned")
          .values({ build_id: build.id, qty: String(qty), due_date: a.due_date ?? null, source_kind: sourceKind, source_id: sourceId })
          .returning(["id"])
          .executeTakeFirstOrThrow();
        plannedId = row.id;
      }
      return { open, plannedId };
    });
    if ("error" in planned) return { ok: false, code: "source_has_line_jobs", error: planned.error };
    const { open, plannedId } = planned;
    // event-loss-ok: The recipe, schedule and counts are stored and execution reads them directly; this optional planning notice does not move stock or record time.
    if (!open) void platform().events.emit("builds.planned.created", { orgId: ctx.orgId, plannedId, buildId: build.id, sourceKind, sourceId });
    // Parts already counted may cover it: a work order for 3 when 5 spare were
    // made is done the moment it exists.
    await closeFilledWorkOrders(db, ctx.orgId, open?.build_id ?? build.id);
    return { ok: true, plannedId, buildId: open?.build_id ?? build.id, buildName: build.name, reused: !!open };
  });

  // The work orders made for one record, with how many each has made. What a
  // sales order reads to say "3 of 5 made" beside its line.
  platform().actions.registerHandler("builds.work-orders-for", async (ctx) => {
    const a = (ctx.args ?? {}) as { source_kind?: string; source_id?: string };
    if (!a.source_kind || !a.source_id) return { ok: true, items: [] };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    const mine = await db
      .selectFrom("builds_planned")
      .innerJoin("builds_builds", "builds_builds.id", "builds_planned.build_id")
      .select(["builds_planned.id as id", "builds_planned.build_id as build_id", "builds_builds.name as build_name", "builds_builds.output_part_id as output_part_id"])
      .where("builds_planned.source_kind", "=", a.source_kind)
      .where("builds_planned.source_id", "=", a.source_id)
      .where("builds_planned.status", "!=", "cancelled")
      .execute();
    const made = await madeByWorkOrder(db, [...new Set(mine.map((m) => m.build_id))]);
    return {
      ok: true,
      items: mine.map((m) => {
        const w = made.get(m.id);
        return { id: m.id, build_id: m.build_id, build_name: m.build_name, output_part_id: m.output_part_id, qty: w?.qty ?? 0, made: w?.made ?? 0, status: w?.status ?? "planned" };
      }),
    };
  });

  // The failure leg of build-one: a recorded build whose fabrication run then
  // failed / was cancelled / was scrapped. Puts every leaf component back into
  // inventory and removes the output credit, and logs a NEGATIVE run so the
  // ledger shows the reversal rather than silently editing history. Fired by the
  // seeded digifab.job.build_reversed wire; not user-invokable.
  platform().actions.registerHandler("builds.reverse-one", async (ctx) => {
    const args = (ctx.args as BuildOneArgs | null) ?? {};
    const ev = (ctx.event?.payload ?? {}) as { buildId?: string; qty?: number; outputCredited?: boolean; unprintedShare?: unknown };
    const buildId =
      args.build_id?.trim() ||
      ev.buildId?.trim() ||
      (ctx.entity?.kind === "builds:build" ? ctx.entity.id : undefined);
    if (!buildId) return { ok: false, skipped: "no build_id" };
    const qty = Math.max(1, Math.floor(Number(args.qty ?? ev.qty ?? 1)) || 1);
    // A deferred output that was never credited has nothing to take back:
    // taking it anyway would remove parts made by some other, good, job.
    const takeBackOutput = ev.outputCredited !== false;

    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<BuildsDB>;
    const build = await db
      .selectFrom("builds_builds")
      .selectAll()
      .where("id", "=", buildId)
      .executeTakeFirst();
    if (!build) return { ok: false, skipped: "build not found" };

    // The run this takes back: the one an Undo names, else the newest not yet
    // taken back. What that run recorded comes back, never a later run's.
    const named = typeof args.run_id === "string" && args.run_id.trim() ? args.run_id.trim() : null;
    const found = await runToReverse(db, buildId, named, qty);
    if (found.error) return { ok: false, error: found.error };
    const target = found.run;
    // A run can be taken back in parts; what finished already is not asked for again.
    const prior = target ? await reversedSoFar(db, target.id) : { count: 0, qty: 0 };
    const started = target ? await reversalOf(db, target.id, prior.count) : undefined;
    const answer = (done: Awaited<ReturnType<typeof finishReversalNow>>) => done.ok
      ? { ok: true, runId: done.done.runId, buildId, qtyReversed: qty, returned: done.done.returned, ...(done.done.notReturned?.length ? { notReturned: done.done.notReturned } : {}) }
      : { ok: false, error: done.error };
    if (started?.status === "done") return { ok: false, error: "That build was already taken back." };
    if (started) {
      try { return answer(await finishReversalNow(db, ctx.orgId, started.id)); } catch (e) { if (isActionRefusal(e)) return { ok: false, error: e.message }; throw e; }
    }
    if (target && target.status !== "done") return { ok: false, error: "That build is still being recorded. Try again in a minute." };
    const lastQty = Number(target?.qty_built) || 0;
    if (target && prior.count > 0 && prior.qty + qty > lastQty + 1e-9) {
      const left = Math.max(0, lastQty - prior.qty);
      return { ok: false, error: left > 0 ? `Only ${left} of the ${lastQty} that run made ${left === 1 ? "is" : "are"} left to take back.` : "That build was already taken back." };
    }

    // What it made goes first, and all of it or nothing: a count the floor
    // clamps to what is left would give every component back for parts already
    // used elsewhere, which is stock from nowhere.
    let output: { partId: string; unmade: number } | null = null;
    if (build.output_part_id && takeBackOutput) {
      const unmade = (Number(build.output_qty) || 1) * qty;
      const part = await platform().entities.lookup(ctx.orgId, "inventory:part", build.output_part_id);
      const left = Number(part?.fields?.qty ?? 0) || 0;
      if (left < unmade) return { ok: false, error: `This build made ${unmade} of ${part?.title ?? "its part"} and ${left} ${left === 1 ? "is" : "are"} left, so it cannot be taken back. Nothing moved.` };
      output = { partId: build.output_part_id, unmade };
    }

    // What the run took, per unit, comes back: a sub-assembly taken from the
    // shelf goes back as itself, not as the parts it would have been made of.
    // A build never run through Cobblr gives back its exploded parts, as before.
    const took = Array.isArray(target?.consumed) ? (target!.consumed as Array<{ part_id?: unknown; quantity?: unknown }>) : [];
    const comps = lastQty > 0 && took.length
      ? took.filter((c) => typeof c.part_id === "string" && Number(c.quantity) > 0).map((c) => ({ part_id: c.part_id as string, quantity: Number(c.quantity) / lastQty }))
      : await explodeLeafComponents(ctx.orgId, buildId);
    // A print melts what it used whatever the verdict (#8758): a line marked to
    // come back returns in full, every other line only for the share the
    // machine never reached. A reversal that names no share (an undo of a
    // build recorded by hand) puts everything back, as before.
    const share = typeof ev.unprintedShare === "number" && Number.isFinite(ev.unprintedShare) ? Math.min(1, Math.max(0, ev.unprintedShare)) : 1;
    const comesBack = share < 1 ? await recoverableParts(db, buildId) : new Set<string>();
    const parts = comps.map((c) => ({ part_id: c.part_id, quantity: c.quantity * qty * (comesBack.has(c.part_id) ? 1 : share) })).filter((c) => c.quantity > 0);

    try {
      const done = await reverseRun(db, ctx.orgId, {
        buildId, target: target?.id ?? null, seq: prior.count, qty, userId: ctx.userId, at: ctx.event?.timestamp,
        viaWire: ctx.event?.trigger_type === "event", full: !!target && prior.qty + qty >= lastQty - 1e-9, output, parts,
      });
      return answer(done);
    } catch (e) {
      if (isActionRefusal(e)) return { ok: false, error: e.message };
      throw e;
    }
  });
}

/** The parts a build's lines (and its sub-assemblies' lines) mark to come back to stock. */
async function recoverableParts(db: Kysely<BuildsDB>, buildId: string): Promise<Set<string>> {
  const parts = new Set<string>();
  const seen = new Set<string>();
  for (let next = [buildId]; next.length; ) {
    next = next.filter((id) => !seen.has(id));
    if (!next.length) break;
    for (const id of next) seen.add(id);
    const lines = await db.selectFrom("builds_components").select(["part_id", "sub_assembly_build_id", "recoverable"]).where("build_id", "in", next).execute();
    for (const l of lines) if (l.part_id && l.recoverable) parts.add(l.part_id);
    const now = await recipesInUse(db, lines.flatMap((l) => l.sub_assembly_build_id ?? []));
    next = lines.flatMap((l) => (l.sub_assembly_build_id ? [now.get(l.sub_assembly_build_id) ?? l.sub_assembly_build_id] : []));
  }
  return parts;
}

// A build is reversed, a reversal is built again: each is the other's inverse
// on the same build and quantity, and each is a run of its own in the history.
function registerUndos(): void {
  const on = (ctx: { entity?: { kind: string; id: string } }, buildId: string) =>
    ctx.entity?.kind === "builds:build" ? { entity_kind: "builds:build", entity_id: ctx.entity.id } : { entity_kind: "builds:build", entity_id: buildId };
  platform().actions.registerUndo("builds.build-one", (result, ctx) => {
    const r = result as { ok?: unknown; buildId?: unknown; qtyBuilt?: unknown; runId?: unknown } | null;
    if (r?.ok !== true || typeof r.buildId !== "string" || typeof r.qtyBuilt !== "number") return null;
    return buildUndoStep(r.buildId, r.qtyBuilt, on(ctx, r.buildId).entity_id, typeof r.runId === "string" ? r.runId : undefined);
  });
  platform().actions.registerUndo("builds.reverse-one", (result, ctx) => {
    const r = result as { ok?: unknown; buildId?: unknown; qtyReversed?: unknown } | null;
    if (r?.ok !== true || typeof r.buildId !== "string" || typeof r.qtyReversed !== "number") return null;
    return { action_id: "builds:build-one", args: { build_id: r.buildId, qty: r.qtyReversed }, ...on(ctx, r.buildId) };
  });
}
