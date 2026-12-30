// A build run is a saved receipt before it is a stock change (#9990, TRUTH-16).
//
// The run is written down as `pending` with what it asked for, then the parts
// are drawn under the run's id (inventory answers a repeat of that id with
// what the first ask took), then the genealogy rows and the output follow. A
// restart at any point leaves a row that says where it got to: the sweep asks
// again under the same keys, and either finishes the run or, when inventory
// said no before moving anything, releases it. A run that took the parts and
// owes its output is `drawn`, and the output goes in under its own key.
//
// A reversal is a run of its own that names the run it takes back, once, and
// carries a key per stock move, so the same restart rules hold.

import { explainRepair } from "@cobblr/platform-contract/heal-pass";
import { randomUUID } from "node:crypto";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { sql, type Kysely } from "kysely";
import { ActionRefusal, isActionRefusal, platform, type EventDelivery } from "@cobblr/platform-contract";
import type { BuildsDB } from "./db.js";
import { unitCostNow } from "@cobblr/platform-contract/stock-cost";
import { tellJobCosts } from "./job-cost.js";
import { consumePlan, planInputs, withoutCost, type BuildPlan } from "./build-engine.js";
import { assertMayStart } from "./on-hold.js";
import { moveStock } from "./api/stock-moves.js";

export class RunPending extends ActionRefusal {
  constructor() {
    super("The build is recorded, but its stock is still being updated. It finishes by itself; do not press Build again.");
  }
}

interface RunAsk {
  plannedId?: string | null;
  chainId?: string;
  rule?: string;
  plan: BuildPlan;
  unitCosts?: Record<string, number>;
  userId: string | null;
  at: string;
  viaWire: boolean;
  inputLots: Record<string, string>;
  outputSerial: string | null;
  outputPartId: string | null;
  outputQty: number;
  /** A fabrication job credits the output when its plate is judged good. */
  deferOutput: boolean;
  qty: number;
}

export interface RunDone {
  runId: string;
  consumed: Array<{ part_id: string; quantity: number; sub_assembly_build_id?: string; unit_cost?: number }>;
  outputNotAdded?: string;
}

/** Write the run down before anything asks inventory for stock. What is on hold
 *  is asked first, and only here: a run on record was let through, and its parts
 *  may already be off the shelf, so refusing it later would forget they left. */
export async function openRun(db: Kysely<BuildsDB>, orgId: string, buildId: string, ask: RunAsk): Promise<string> {
  const open = ask.plannedId ? [] : await db.selectFrom("builds_planned").select("id").where("build_id", "=", buildId).where("released_at", "is not", null).where("status", "=", "planned").limit(2).execute();
  // The job it is for is asked too: a hold on that customer's order stops the run.
  await assertMayStart(orgId, buildId, ask.plannedId ?? (open.length === 1 ? open[0]!.id : null));
  if (ask.plannedId) {
    const job = await db.selectFrom("builds_planned").select(["build_id", "status", "released_at"]).where("id", "=", ask.plannedId).executeTakeFirst();
    if (!job || job.build_id !== buildId || !job.released_at || job.status !== "planned") throw new ActionRefusal("Choose an open floor job for this recipe.");
  } else {
    if (open.length > 1) throw new ActionRefusal("More than one floor job uses this recipe. Record the material run from its floor job.");
    ask = { ...ask, plannedId: open[0]?.id ?? null };
  }
  const unitCosts: Record<string, number> = {};
  for (const part of planInputs(ask.plan)) {
    const unit = await unitCostNow(platform(), orgId, part.part_id, ask.userId);
    if (unit != null) unitCosts[part.part_id] = unit;
  }
  ask = { ...ask, unitCosts };
  const run = await db.transaction().execute(async (trx) => {
    if (ask.plannedId) {
      const job = await trx.selectFrom("builds_planned").select(["status", "build_id"]).where("id", "=", ask.plannedId).forShare().executeTakeFirst();
      if (!job || job.status !== "planned" || job.build_id !== buildId) throw new ActionRefusal("That floor job is no longer open for a material run.");
    }
    return trx.insertInto("builds_runs").values({
      build_id: buildId,
      planned_id: ask.plannedId ?? null,
      qty_built: String(ask.qty),
      consumed: sql`'[]'::jsonb` as never,
      built_by: ask.userId,
      status: "pending",
      plan: sql`${JSON.stringify({ ...ask, chainId: platform().activity.context().chainId ?? randomUUID(), rule: platform().activity.context().reason?.rule })}::jsonb` as never,
    }).returning(["id"]).executeTakeFirstOrThrow();
  });
  return run.id;
}

/** Finish one run: take its parts, write its genealogy, add its output. A
 *  refusal that moved nothing releases the run and is thrown; anything else
 *  (inventory unreachable, a crash answer) leaves the run for the next try. */
export async function finishRun(db: Kysely<BuildsDB>, orgId: string, runId: string, replay = false): Promise<RunDone> {
  const run = await db.selectFrom("builds_runs").selectAll().where("id", "=", runId).executeTakeFirst();
  if (!run) throw new ActionRefusal("That build was released: the stock was not there, so nothing was taken.");
  const ask = run.plan as RunAsk | null;
  if (!ask) return { runId, consumed: withoutCost(asConsumed(run.consumed)) };
  return platform().activity.chain(() => platform().activity.decision(ask.rule ?? "A saved build receipt must finish its stock draws and output once, even after a restart.", async () => {
  let consumed = asConsumed(run.consumed);
  if (run.status === "pending") {
    try {
      consumed = (await consumePlan(orgId, ask.userId, run.build_id, ask.plan, { runId, replay })).map(c => ask.unitCosts?.[c.part_id] == null ? c : { ...c, unit_cost: ask.unitCosts[c.part_id] });
    } catch (error) {
      if (isActionRefusal(error)) {
        await db.deleteFrom("builds_runs").where("id", "=", runId).where("status", "=", "pending").execute();
        await explainRepair(orgId, "builds:build", run.build_id, "The build’s parts were refused before any stock moved, so its unfinished receipt was released.", { run_pending: true }, { run_pending: false, stock_moved: false });
      }
      throw error;
    }
    await db.transaction().execute(async trx => {
      const moved = await trx.updateTable("builds_runs").set({ consumed: sql`${JSON.stringify(consumed)}::jsonb` as never, status: "drawn" }).where("id", "=", runId).where("status", "=", "pending").returning("id").executeTakeFirst();
      // Another finisher got here first: its genealogy is already written.
      if (!moved) return;
      if (consumed.length > 0) {
        await trx.insertInto("builds_run_inputs").values(consumed.map(c => ({ run_id: runId, part_id: c.part_id, lot_code: ask.inputLots[c.part_id] ?? null, quantity: String(c.quantity) }))).execute();
      }
      if (ask.outputPartId || ask.outputSerial) {
        await trx.insertInto("builds_run_outputs").values({ run_id: runId, part_id: ask.outputPartId, serial_code: ask.outputSerial, quantity: String(ask.outputQty) }).execute();
      }
    });
  }
  let outputNotAdded: string | undefined;
  if (run.status !== "done") {
    let note: string | null = null;
    if (ask.outputPartId && !ask.deferOutput) {
      const moved = await moveStock({ orgId, userId: ask.userId, partId: ask.outputPartId, delta: ask.outputQty, reason: `build-output:${run.build_id}`, event: "builds.build.completed", at: ask.at, key: { operationId: run.output_operation_id } });
      if (!moved.ok && moved.transient) return { runId, consumed: withoutCost(consumed), outputNotAdded: moved.error };
      if (!moved.ok) note = moved.error;
    }
    const payload = { orgId, buildId: run.build_id, qtyBuilt: ask.qty, ...(ask.viaWire ? { viaWire: true } : {}) };
    const delivery = await db.transaction().execute(async trx => {
      const staged = await platform().events.stage?.(trx, "builds.build.completed", payload);
      await trx.updateTable("builds_runs").set({ status: "done", output_note: note }).where("id", "=", runId).execute();
      return staged;
    });
    outputNotAdded = note ?? undefined;
    if (replay) await explainRepair(orgId, "builds:build", run.build_id, "An interrupted build receipt finished its recorded draws and output using the original operation keys.", { run_status: run.status }, { run_status: "done", output_added: !note && !ask.deferOutput });
    await platform().events.emit("builds.build.completed", payload, delivery);
  } else if (run.output_note) outputNotAdded = run.output_note;
  await tellJobCosts(db, orgId, run.planned_id ?? run.build_id);
  return { runId, consumed: withoutCost(consumed), ...(outputNotAdded ? { outputNotAdded } : {}) };
  }, orgId), ask.chainId);
}

/** One process finishes a run at a time, the sweep's lock: a request that
 *  outlived the sweep's minute would otherwise finish it a second time beside
 *  it. Held elsewhere, the run is that process's to finish. */
async function underRunLock<T>(orgId: string, runId: string, work: () => Promise<T>): Promise<T> {
  let out: { value: T } | undefined;
  const ran = await platform().exclusive.run(`builds:run:${orgId}:${runId}`, async () => { out = { value: await work() }; });
  if (!ran.ran || !out) throw new RunPending();
  return out.value;
}

/** Finish a run for a person who just asked: a refusal is theirs to read, and
 *  anything unfinished is the sweep's, said so. */
export async function finishRunNow(db: Kysely<BuildsDB>, orgId: string, runId: string): Promise<RunDone> {
  try {
    return await underRunLock(orgId, runId, () => finishRun(db, orgId, runId));
  } catch (error) {
    if (isActionRefusal(error)) throw error;
    console.error("[builds] a run is waiting to finish:", (error as Error).message);
    throw new RunPending();
  }
}

function asConsumed(value: unknown): RunDone["consumed"] {
  return Array.isArray(value) ? (value as RunDone["consumed"]) : [];
}

// ───────────────────────── taking a run back ─────────────────────────

interface ReversalPlan {
  chainId?: string;
  rule?: string;
  buildId: string;
  userId: string | null;
  at: string | null;
  viaWire: boolean;
  qty: number;
  full: boolean;
  output: { partId: string; unmade: number; operationId: string } | null;
  parts: Array<{ part_id: string; quantity: number; operationId: string }>;
  returned?: Array<{ part_id: string; quantity: number }>;
  notReturned?: Array<{ part_id: string; quantity: number; error: string }>;
}

export interface ReversalDone {
  runId: string;
  returned: Array<{ part_id: string; quantity: number }>;
  notReturned?: Array<{ part_id: string; quantity: number; error: string }>;
}

type RunRow = { id: string; qty_built: string; consumed: unknown; status: string; reversed_by_run_id: string | null };

/** The run an Undo or a reversal takes back: the one it names, else the
 *  newest that is done and not yet taken back, a run of the same size first. */
export async function runToReverse(db: Kysely<BuildsDB>, buildId: string, runId: string | null, qty: number): Promise<{ run: RunRow | null; error?: string }> {
  if (runId) {
    const run = await db.selectFrom("builds_runs").select(["id", "qty_built", "consumed", "status", "reversed_by_run_id", "reverses_run_id"]).where("id", "=", runId).where("build_id", "=", buildId).executeTakeFirst();
    if (!run || Number(run.qty_built) <= 0 || run.reverses_run_id) return { run: null, error: "That run of the build is not on record, so there is nothing to take back." };
    return { run };
  }
  const run = await db.selectFrom("builds_runs").select(["id", "qty_built", "consumed", "status", "reversed_by_run_id"])
    .where("build_id", "=", buildId).where(sql<boolean>`qty_built::numeric > 0`).where("status", "=", "done")
    .where("reversed_by_run_id", "is", null).where("reverses_run_id", "is", null)
    .orderBy(sql`(qty_built::numeric = ${qty}) desc`).orderBy("built_at", "desc").executeTakeFirst();
  return { run: run ?? null };
}

/** What was already taken back of a run, by the reversals that finished. */
export async function reversedSoFar(db: Kysely<BuildsDB>, runId: string): Promise<{ count: number; qty: number }> {
  const r = await sql<{ n: string; q: string | null }>`select count(*)::text as n, sum(-qty_built::numeric)::text as q from builds_runs where reverses_run_id = ${runId}::uuid and status = 'done'`.execute(db);
  return { count: Number(r.rows[0]?.n ?? 0), qty: Number(r.rows[0]?.q ?? 0) };
}

/** The reversal already started for this part of this run, if any: the same
 *  Undo pressed again finds it and finishes it, and a later part is a new one. */
export async function reversalOf(db: Kysely<BuildsDB>, runId: string, seq: number): Promise<{ id: string; status: string } | undefined> {
  return db.selectFrom("builds_runs").select(["id", "status"]).where("reverses_run_id", "=", runId).where("reversal_seq", "=", seq).executeTakeFirst();
}

export async function reverseRun(db: Kysely<BuildsDB>, orgId: string, o: {
  buildId: string;
  target: string | null;
  /** Which part of the target this takes back (reversedSoFar's count). */
  seq: number;
  qty: number;
  userId: string | null;
  at?: string;
  viaWire: boolean;
  full: boolean;
  output: { partId: string; unmade: number } | null;
  parts: Array<{ part_id: string; quantity: number }>;
}): Promise<{ ok: true; done: ReversalDone } | { ok: false; error: string }> {
  const plan: ReversalPlan = {
    chainId: platform().activity.context().chainId ?? randomUUID(), rule: platform().activity.context().reason?.rule,
    buildId: o.buildId, userId: o.userId, at: o.at ?? null, viaWire: o.viaWire, qty: o.qty, full: o.full,
    output: o.output ? { ...o.output, operationId: randomUUID() } : null,
    parts: o.parts.map(p => ({ ...p, operationId: randomUUID() })),
  };
  let id: string;
  try {
    // check-then-insert: the catch below recovers the existing reversal after a duplicate press.
    const row = await db.insertInto("builds_runs").values({
      build_id: o.buildId,
      planned_id: o.target ? (await db.selectFrom("builds_runs").select("planned_id").where("id", "=", o.target).executeTakeFirst())?.planned_id ?? null : null,
      qty_built: String(-o.qty),
      consumed: sql`'[]'::jsonb` as never,
      built_by: o.userId,
      status: "pending",
      plan: sql`${JSON.stringify(plan)}::jsonb` as never,
      reverses_run_id: o.target,
      reversal_seq: o.target ? o.seq : null,
    }).returning(["id"]).executeTakeFirstOrThrow();
    id = row.id;
  } catch (error) {
    // The unique index: another press of the same Undo got here first.
    const again = o.target ? await reversalOf(db, o.target, o.seq) : undefined;
    if (!again) throw error;
    return finishReversalNow(db, orgId, again.id);
  }
  return finishReversalNow(db, orgId, id);
}

export async function finishReversalNow(db: Kysely<BuildsDB>, orgId: string, id: string): Promise<{ ok: true; done: ReversalDone } | { ok: false; error: string }> {
  try {
    return await underRunLock(orgId, id, () => finishReversal(db, orgId, id));
  } catch (error) {
    if (isActionRefusal(error)) throw error;
    console.error("[builds] a reversal is waiting to finish:", (error as Error).message);
    throw new RunPending();
  }
}

export async function finishReversal(db: Kysely<BuildsDB>, orgId: string, id: string): Promise<{ ok: true; done: ReversalDone } | { ok: false; error: string }> {
  const row = await db.selectFrom("builds_runs").selectAll().where("id", "=", id).executeTakeFirst();
  const plan = row?.plan as ReversalPlan | null | undefined;
  if (!row || !plan) return { ok: false, error: "That take-back is not on record." };
  if (row.status === "done") return { ok: true, done: { runId: id, returned: plan.returned ?? [], ...(plan.notReturned?.length ? { notReturned: plan.notReturned } : {}) } };
  const at = plan.at ?? undefined;
  // What it made goes first, and all of it or nothing.
  if (plan.output) {
    const back = await moveStock({ orgId, userId: plan.userId, partId: plan.output.partId, delta: -plan.output.unmade, reason: `build-output-reversed:${plan.buildId}`, event: "builds.build.reversed", at, key: { operationId: plan.output.operationId } });
    if (!back.ok && back.transient) throw new Error(back.error);
    if (!back.ok) {
      await db.deleteFrom("builds_runs").where("id", "=", id).where("status", "=", "pending").execute();
      return { ok: false, error: `What this build made could not be taken back: ${back.error} Nothing else moved.` };
    }
  }
  const returned: Array<{ part_id: string; quantity: number }> = [];
  const notReturned: Array<{ part_id: string; quantity: number; error: string }> = [];
  for (const p of plan.parts) {
    const moved = await moveStock({ orgId, userId: plan.userId, partId: p.part_id, delta: p.quantity, reason: `build-reversed:${plan.buildId}`, event: "builds.build.reversed", at, key: { operationId: p.operationId } });
    if (moved.ok) returned.push({ part_id: p.part_id, quantity: p.quantity });
    else if (moved.transient) throw new Error(moved.error);
    else notReturned.push({ part_id: p.part_id, quantity: p.quantity, error: moved.error });
  }
  const payload = { orgId, buildId: plan.buildId, qtyReversed: plan.qty, viaWire: plan.viaWire };
  let delivery: EventDelivery | undefined;
  const original = row.reverses_run_id ? await db.selectFrom("builds_runs").select("consumed").where("id", "=", row.reverses_run_id).executeTakeFirst() : undefined;
  const costs = new Map(asConsumed(original?.consumed).map(c => [c.part_id, c.unit_cost]));
  await db.transaction().execute(async trx => {
    delivery = await platform().events.stage?.(trx, "builds.build.reversed", payload);
    await trx.updateTable("builds_runs").set({
      status: "done",
      // jsonb-replace-ok: a reversal's row owns its whole list; it was '[]' until now and nothing else writes it
      consumed: sql`${JSON.stringify(returned.map(r => ({ ...r, quantity: -r.quantity, ...(costs.get(r.part_id) == null ? {} : { unit_cost: costs.get(r.part_id) }) })))}::jsonb` as never,
      plan: sql`${JSON.stringify({ ...plan, returned, notReturned })}::jsonb` as never,
    }).where("id", "=", id).execute();
    if (plan.full && row.reverses_run_id) {
      await trx.updateTable("builds_runs").set({ reversed_by_run_id: id }).where("id", "=", row.reverses_run_id).execute();
    }
  });
  await tellJobCosts(db, orgId, row.planned_id ?? plan.buildId);
  await platform().events.emit("builds.build.reversed", payload, delivery);
  return { ok: true, done: { runId: id, returned, ...(notReturned.length ? { notReturned } : {}) } };
}

// ───────────────────────── after a restart ─────────────────────────

/** Finish every run and take-back that a restart or a failed answer left. */
export async function recoverRuns(db: Kysely<BuildsDB>, orgId: string): Promise<number> {
  // A request gets a minute to finish its own run before the sweep joins it.
  const waiting = await db.selectFrom("builds_runs").select(["id", "qty_built", "plan"]).where("status", "<>", "done")
    .where("built_at", "<", sql<Date>`now() - interval '1 minute'`).orderBy("built_at").limit(25).execute();
  let finished = 0;
  for (const w of waiting) {
    // SKIP-IF-BUSY OK: a timer tick; a run held by a request or another process is theirs to finish, and the next tick asks again.
    await platform().exclusive.run(`builds:run:${orgId}:${w.id}`, async () => {
      try {
        if (Number(w.qty_built) < 0) {
          const cause = w.plan as ReversalPlan | null;
          await platform().activity.chain(() => platform().activity.decision(cause?.rule ?? "An unfinished take-back returns only the stock its saved receipt records.", () => finishReversal(db, orgId, w.id), orgId), cause?.chainId);
        }
        else await finishRun(db, orgId, w.id, true);
        finished++;
      // pass-catch: a run that cannot finish yet stays as it is and the next sweep asks again.
      } catch (error) {
        console.error(`[builds] run ${w.id} is still waiting:`, (error as Error).message);
      }
    });
  }
  return finished;
}

export async function hasUnfinishedRuns({ db }: { db: unknown }): Promise<boolean> {
  return !!await (db as Kysely<BuildsDB>).selectFrom("builds_runs").select("id").where("status", "<>", "done").limit(1).executeTakeFirst();
}

export function registerRunRecovery(): void {
  // SAYS-WHY: stock-write.ts owns keyed stock changes; finishRun explains a recovered receipt after its writes, outside the genealogy transaction.
  platform().sweeps.register(narrowSweep({
    name: "builds.run-recovery", module: "builds", everyMs: 60_000,
    visit: async ({ orgId, db }) => { await recoverRuns(db as Kysely<BuildsDB>, orgId); },
  }, hasUnfinishedRuns));
}
