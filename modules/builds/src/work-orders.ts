import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// Work orders: planned builds, and how much of each has been made.
//
// "Made" is never stored. It is the good count the build's one quality record
// holds (builds_op_qty: hand-logged good parts and judged prints alike), handed
// out to the build's planned orders oldest first. So two orders for the same
// part never both claim the same brackets, a plate that makes more than the
// first order needs spills into the next, and a re-delivered verdict (which the
// quality record already refuses to count twice) cannot count twice here
// either. An order is done when what it has been handed reaches its qty.
//
// A planned build released to the floor (jobs.ts) counts its own: what came out
// good of its last operation, portions split off it included. It takes nothing
// from the shared pool and gives nothing to it.

import { sql, type Kysely } from "kysely";
import type { BuildsDB } from "./db.js";
import { madeByJobs } from "./jobs.js";

export interface WorkOrderMade {
  id: string;
  build_id: string;
  qty: number;
  made: number;
  status: string;
  source_kind: string | null;
  source_id: string | null;
  created_at: Date;
  /** On the floor as a job: it closes through its operations, never by a count here. */
  job?: boolean;
}

/**
 * Hand a build's good count out to its planned orders, oldest first.
 *
 * The pool is every good part counted for the build since its oldest
 * non-cancelled planned order was made. Orders already marked done take their
 * full qty first (they were filled), so what they used is never handed on.
 */
export async function madeByWorkOrder(db: Kysely<BuildsDB>, buildIds: string[]): Promise<Map<string, WorkOrderMade>> {
  const out = new Map<string, WorkOrderMade>();
  if (buildIds.length === 0) return out;
  const plans = await db
    .selectFrom("builds_planned")
    .select(["id", "build_id", "qty", "status", "source_kind", "source_id", "created_at", "released_at"])
    .where("build_id", "in", buildIds)
    .where("status", "!=", "cancelled")
    .where("assembly", "is", null)
    .orderBy("created_at", "asc")
    .orderBy("id", "asc")
    .execute();
  const jobs = plans.filter((p) => p.released_at);
  const madeByJob = await madeByJobs(db, jobs.map((p) => p.id));
  for (const p of jobs) {
    out.set(p.id, { id: p.id, build_id: p.build_id, qty: Number(p.qty) || 0, made: madeByJob.get(p.id)?.made ?? 0, status: p.status, source_kind: p.source_kind, source_id: p.source_id, created_at: p.created_at, job: true });
  }
  const byBuild = new Map<string, typeof plans>();
  const lines = plans.filter((p) => !p.released_at);
  for (const p of lines) (byBuild.get(p.build_id) ?? byBuild.set(p.build_id, []).get(p.build_id)!).push(p);
  const ownRouting = new Set((await db.selectFrom("builds_builds").select("id").where("id", "in", buildIds).where(sql<boolean>`metadata -> 'made_for' is not null`).execute()).map((b) => b.id));
  const earliest = lines.reduce<Date | null>((min, p) => !min || p.created_at < min ? p.created_at : min, null);
  const goodRows = earliest ? await db.selectFrom("builds_op_qty")
    .leftJoin("builds_operations", "builds_operations.id", "builds_op_qty.operation_id")
    .select(["builds_op_qty.build_id", "builds_op_qty.quantity", "builds_op_qty.logged_at", "builds_operations.seq"])
    .where("builds_op_qty.build_id", "in", [...byBuild.keys()]).where("builds_op_qty.kind", "=", "good")
    .where("builds_op_qty.planned_id", "is", null)
    .where("builds_op_qty.logged_at", ">=", earliest).execute() : [];
  const goodByBuild = new Map<string, typeof goodRows>();
  for (const row of goodRows) {
    const since = byBuild.get(row.build_id)?.[0]?.created_at;
    if (since && row.logged_at >= since) (goodByBuild.get(row.build_id) ?? goodByBuild.set(row.build_id, []).get(row.build_id)!).push(row);
  }
  for (const [buildId, list] of byBuild) {
    const good = goodByBuild.get(buildId) ?? [];
    // A routing's pieces are counted again at each step they pass: what is made is what came through the last one counted.
    const last = ownRouting.has(buildId) ? Math.max(...good.map((r) => Number(r.seq ?? 0))) : null;
    let pool = good.filter((r) => last === null || Number(r.seq ?? 0) === last).reduce((a, r) => a + (Number(r.quantity) || 0), 0);
    for (const p of list) {
      const qty = Number(p.qty) || 0;
      const made = Math.min(qty, pool);
      pool -= made;
      out.set(p.id, {
        id: p.id,
        build_id: p.build_id,
        qty,
        made,
        status: p.status,
        source_kind: p.source_kind,
        source_id: p.source_id,
        created_at: p.created_at,
      });
    }
  }
  return out;
}

/** Mark every open work order of a build that has been handed its full qty
 *  done, and say so. Called after good parts are counted. */
export async function closeFilledWorkOrders(db: Kysely<BuildsDB>, orgId: string, buildId: string): Promise<string[]> {
  const made = await madeByWorkOrder(db, [buildId]);
  const closed: string[] = [];
  for (const w of made.values()) {
    if (w.job || w.status !== "planned" || w.qty <= 0 || w.made < w.qty) continue;
    await db.transaction().execute(async trx => {
      const r = await trx
      .updateTable("builds_planned")
      .set({ status: "done", updated_at: new Date() })
      .where("id", "=", w.id)
      .where("status", "=", "planned")
      .executeTakeFirst();
      if (Number(r.numUpdatedRows ?? 0n) === 0) return;
      closed.push(w.id);
    await keepEvent(trx, `builds:${buildId}`, "builds.planned.completed", {
      orgId,
      plannedId: w.id,
      buildId,
      sourceKind: w.source_kind,
      sourceId: w.source_id,
      made: w.made,
    });
    });
    await deliverKeptEvents(orgId, db, [`builds:${buildId}`]);
  }
  return closed;
}
