import { randomUUID } from "node:crypto";
import { sql, type Kysely } from "kysely";
import type { BuildsDB } from "./db.js";

async function logCounts(db: Kysely<BuildsDB>, buildIds: string[]) {
  const counts = new Map(buildIds.map(id => [id, { quantity: 0, time: 0, runs: 0 }]));
  if (!buildIds.length) return counts;
  for (const [table, field] of [["builds_op_qty", "quantity"], ["builds_op_time", "time"], ["builds_runs", "runs"]] as const) {
    const rows = await db.selectFrom(table).select("build_id").select(eb => eb.fn.countAll<string>().as("count"))
      .where("build_id", "in", buildIds).groupBy("build_id").execute();
    for (const row of rows) counts.get(row.build_id)![field] = Number(row.count);
  }
  return counts;
}

export interface LaunchLine { id: string; part_id: string | null; description: string | null; qty: number }
export interface LaunchItem { line_id: string; planned_id?: string; build_id?: string; build_name?: string; reused?: boolean; reason?: string }

export async function launchOrderWork(db: Kysely<BuildsDB>, sourceKind: string, sourceId: string, lines: LaunchLine[], due: string | null) {
  const receipt = randomUUID();
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`work-launch:${sourceKind}:${sourceId}`}, 0))`.execute(trx);
    const items: LaunchItem[] = [];
    // Every recipe is locked up front, in one order: two orders that share recipes wait in turn and never on each other.
    const partIds = [...new Set(lines.flatMap(line => line.part_id ? [line.part_id] : []))];
    const builds = partIds.length ? await trx.selectFrom("builds_builds").select(["id", "name", "metadata", "output_part_id", "item_revision_id", "updated_at"]).where("output_part_id", "in", partIds).orderBy("id").forNoKeyUpdate().execute() : [];
    // A part kept by revision is made to the revision in use: never to a draft, however lately somebody edited it.
    const revisionIds = [...new Set(builds.flatMap(build => build.item_revision_id ? [build.item_revision_id] : []))];
    const revisions = new Map((revisionIds.length ? await trx.selectFrom("builds_item_revisions").select(["id", "rev", "status"]).where("id", "in", revisionIds).execute() : []).map(r => [r.id, r]));
    const mayMake = (build: typeof builds[number]) => !build.item_revision_id || revisions.get(build.item_revision_id)?.status === "released";
    const byPart = new Map<string, typeof builds[number]>();
    for (const build of [...builds].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime() || a.id.localeCompare(b.id))) {
      // A routing planned for one job is not the part's own recipe.
      if ((build.metadata as { made_for?: unknown } | null)?.made_for) continue;
      if (build.output_part_id && mayMake(build) && !byPart.has(build.output_part_id)) byPart.set(build.output_part_id, build);
    }
    const existing = await trx.selectFrom("builds_planned").select(["id", "status", "build_id", "launch_key"]).where("source_kind", "=", sourceKind).where("source_id", "=", sourceId).execute();
    const byKey = new Map(existing.filter(plan => plan.launch_key).map(plan => [plan.launch_key, plan]));
    const separateBuilds = new Set(existing.filter(plan => !plan.launch_key && plan.status !== "cancelled").map(plan => plan.build_id));
    const baselines = await logCounts(trx, builds.map(build => build.id));
    for (const line of lines) {
      if (!Number.isFinite(line.qty) || line.qty <= 0) { items.push({ line_id: line.id, reason: "This line has no remaining quantity to make." }); continue; }
      if (!line.part_id) { items.push({ line_id: line.id, reason: `${line.description || "This line"} is not a tracked material or part.` }); continue; }
      const key = JSON.stringify([sourceKind, sourceId, line.id]);
      const prior = byKey.get(key);
      if (prior) {
        items.push(prior.status === "cancelled" ? { line_id: line.id, reason: "This line's work was taken back. Plan a new job explicitly." } : { line_id: line.id, planned_id: prior.id, reused: true });
        continue;
      }
      const separate = builds.find(b => b.output_part_id === line.part_id && separateBuilds.has(b.id));
      if (separate) { items.push({ line_id: line.id, reason: `${separate.name} already has work planned separately for this order. Review that job instead of starting it twice.` }); continue; }
      const build = byPart.get(line.part_id);
      const recipes = builds.filter(b => b.output_part_id === line.part_id && !(b.metadata as { made_for?: unknown } | null)?.made_for);
      if (!build && recipes.length) { items.push({ line_id: line.id, reason: `No revision of ${recipes[0]!.name} is released, so nothing may be made to it yet.` }); continue; }
      if (!build) { items.push({ line_id: line.id, reason: `Nothing is set up to make ${line.description || "this part"}. Add its recipe first.` }); continue; }
      if ((build.metadata as { assembly?: unknown } | null)?.assembly) { items.push({ line_id: line.id, reason: `${build.name} needs its assembly work order workflow and reviewed kit.` }); continue; }
      const baseline = baselines.get(build.id)!;
      const plan = await trx.insertInto("builds_planned").values({ build_id: build.id, qty: String(line.qty), due_date: due, source_kind: sourceKind, source_id: sourceId, launch_key: key, launch_receipt: receipt, launch_baseline: baseline }).returning("id").executeTakeFirstOrThrow();
      byKey.set(key, { id: plan.id, status: "planned", build_id: build.id, launch_key: key });
      items.push({ line_id: line.id, planned_id: plan.id, build_id: build.id, build_name: build.name, reused: false });
    }
    return { ok: true as const, receipt, items, summary: items.map((item, index) => `Line ${index + 1}: ${item.reason || (item.reused ? "This line already has its job." : `Started ${item.build_name}.`)}`).join(" ") };
  });
}

export async function undoOrderWork(db: Kysely<BuildsDB>, sourceKind: string, sourceId: string, receipt: string) {
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`work-launch:${sourceKind}:${sourceId}`}, 0))`.execute(trx);
    // Counts and time currently belong to a recipe, not to one planned run.
    // A log committed during this check stays logged even if Undo cancels the plan.
    // Only recipe rows are locked; clocks and counts must remain available.
    const plans = await trx.selectFrom("builds_planned").selectAll().where("source_kind", "=", sourceKind).where("source_id", "=", sourceId).where("launch_receipt", "=", receipt).forUpdate().execute();
    const buildIds = [...new Set(plans.map(plan => plan.build_id))];
    if (buildIds.length) await trx.selectFrom("builds_builds").select("id").where("id", "in", buildIds).orderBy("id").forNoKeyUpdate().execute();
    const currentCounts = await logCounts(trx, buildIds);
    for (const plan of plans) {
      if (plan.status === "cancelled") continue;
      if (!plan.launch_baseline || plan.updated_at.getTime() !== plan.created_at.getTime()) return { ok: false as const, error: "The job changed after it was started. Nothing was taken back." };
      const now = currentCounts.get(plan.build_id)!;
      const baseline = plan.launch_baseline;
      const changed = typeof baseline.quantity !== "number" || typeof baseline.time !== "number" || typeof baseline.runs !== "number"
        || now.quantity > baseline.quantity || now.time > baseline.time || now.runs > baseline.runs;
      if (changed || plan.status !== "planned") return { ok: false as const, error: "Work was recorded or the job changed. Nothing was taken back; review its jobs individually." };
    }
    const ids = plans.filter(p => p.status === "planned").map(p => p.id);
    if (ids.length) await trx.updateTable("builds_planned").set({ status: "cancelled", updated_at: new Date() }).where("id", "in", ids).execute();
    return { ok: true as const, summary: `Took back ${ids.length} ${ids.length === 1 ? "job" : "jobs"} from this start. Other jobs and stock are unchanged.` };
  });
}
