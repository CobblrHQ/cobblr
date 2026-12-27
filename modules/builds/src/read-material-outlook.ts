import { freeFor, stockTotalOf, holdTarget } from "@cobblr/platform-contract/stock-free";
import { dayIn, WORKSPACE_ZONE_UNSET } from "@cobblr/platform-contract/day";
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "./db.js";
import { madeByWorkOrder } from "./work-orders.js";
import { planWith, type RawComponentRow } from "./build-engine.js";
import { materialOutlook, type MaterialDemand, type MaterialDelivery } from "./material-outlook.js";

export async function readMaterialOutlook(orgId: string, deliveries: MaterialDelivery[], deliveriesKnown = true, today?: string, reader?: { userId: string; role: string }) {
  today ??= dayIn(new Date(), (await platform().orgs?.get(orgId))?.time_zone || WORKSPACE_ZONE_UNSET);
  const db = await platform().tenants.getDb(orgId) as Kysely<BuildsDB>;
  const jobs = await db.selectFrom("builds_planned as p").innerJoin("builds_builds as b", "b.id", "p.build_id")
    .select(["p.id", "p.build_id", "p.qty", "p.due_date", "b.name"])
    .where("p.status", "=", "planned").orderBy("p.due_date").orderBy("p.id").limit(1001).execute();
  if (jobs.length > 1000) return { ok: false, issue: "Material outlook is unavailable above 1,000 open jobs. No partial forecast is shown.", items: [] };
  const deliveriesByPart = new Map<string, MaterialDelivery[]>();
  for (const delivery of deliveries) {
    if (!deliveriesByPart.has(delivery.part_id)) deliveriesByPart.set(delivery.part_id, []);
    deliveriesByPart.get(delivery.part_id)!.push(delivery);
  }
  const made = await madeByWorkOrder(db, [...new Set(jobs.map(job => job.build_id))]);
  const demands: MaterialDemand[] = [];
  const used = new Map<string, number>();
  const stock = new Map<string, number>();
  const names = new Map<string, string>();
  const onHand = new Map<string, number>();
  const partFields = new Map<string, Record<string, unknown>>();
  const usedHolds = new Map<string, number>();
  const issues = new Map<string, string>();
  const recipes = new Map<string, RawComponentRow[]>();
  const outputs = new Map<string, { part_id: string | null; per_build: number; name: string }>();
  for (let next = [...new Set(jobs.map(job => job.build_id))]; next.length;) {
    const rows = await db.selectFrom("builds_components").selectAll().where("build_id", "in", next).orderBy("created_at").limit(10001).execute();
    if (rows.length + [...recipes.values()].reduce((sum, recipe) => sum + recipe.length, 0) > 10000) return { ok: false, issue: "Material outlook is unavailable above 10,000 recipe lines. No partial forecast is shown.", items: [] };
    const builds = await db.selectFrom("builds_builds").select(["id", "output_part_id", "output_qty", "name"]).where("id", "in", next).execute();
    for (const id of next) recipes.set(id, []);
    for (const row of rows) recipes.get(row.build_id)!.push({ ...row, quantity: Number(row.quantity) });
    for (const build of builds) outputs.set(build.id, { part_id: build.output_part_id, per_build: Number(build.output_qty), name: build.name });
    next = [...new Set(rows.flatMap(row => row.sub_assembly_build_id && !recipes.has(row.sub_assembly_build_id) ? [row.sub_assembly_build_id] : []))];
  }
  const allComponents = [...recipes.values()].flat();
  const subIds = new Set(allComponents.flatMap(row => row.sub_assembly_build_id ? [row.sub_assembly_build_id] : []));
  const ids = [...new Set([
    ...allComponents.flatMap(row => row.part_id ? [row.part_id] : []),
    ...[...subIds].flatMap(id => outputs.get(id)?.part_id ? [outputs.get(id)!.part_id!] : []),
  ])];
  const parts = await platform().entities.lookupMany(orgId, ids.map(id => ({ kind: "inventory:part", id })), reader);
  const byId = new Map(parts.map(part => [part.id, part]));
  for (const id of ids) {
    const part = byId.get(id);
    const quantity = Number(part?.fields?.stock_total ?? part?.fields?.qty ?? 0);
    if (!part) issues.set(id, "Its recipe names a material that is gone.");
    else if (part.fields?.stock_total == null && part.fields?.qty == null) issues.set(id, "This material’s stock quantity is not available to this reader.");
    else if (!Number.isFinite(quantity) || quantity < 0) issues.set(id, "This material has an invalid stock quantity.");
    onHand.set(id, issues.has(id) ? 0 : stockTotalOf(part?.fields));
    partFields.set(id, issues.has(id) ? {} : part?.fields ?? {});
    stock.set(id, issues.has(id) ? 0 : freeFor(part?.fields));
    names.set(id, part?.title ?? id);
  }
  const load = (id: string) => {
    if (!outputs.has(id)) {
      issues.set(`recipe:${id}`, "Its recipe names a sub-assembly that is gone.");
      return [];
    }
    return (recipes.get(id) ?? []).map(row => {
      if (!Number.isFinite(row.quantity) || row.quantity <= 0) {
        issues.set(row.part_id ?? `recipe:${id}`, "Its recipe has an invalid material quantity.");
        return { ...row, quantity: 0 };
      }
      return row;
    });
  };
  for (const job of jobs) {
    const remaining = Math.max(0, Number(job.qty) - (made.get(job.id)?.made ?? 0));
    if (!Number.isFinite(remaining) || Number(job.qty) <= 0) {
      for (const row of recipes.get(job.build_id) ?? []) if (row.part_id) issues.set(row.part_id, "Its job has an invalid quantity.");
      continue;
    }
    if (!remaining) continue;
    const reservedForJob = (id: string) => {
      const target = holdTarget("builds", "build", job.build_id);
      const held = freeFor(partFields.get(id), { purpose: target }) - (stock.get(id) ?? 0);
      return Math.max(0, held - (usedHolds.get(JSON.stringify([id, target])) ?? 0));
    };
    const availableForJob = async (id: string) => Math.max(0, (stock.get(id) ?? 0)
      + (deliveriesByPart.get(id) ?? []).filter(d => Number.isFinite(d.quantity) && d.quantity > 0 && d.day !== null && d.day >= today && job.due_date !== null && d.day <= job.due_date).reduce((sum, d) => sum + d.quantity, 0)
      - (used.get(id) ?? 0)) + reservedForJob(id);
    const outputQty = outputs.get(job.build_id)?.per_build;
    let plan;
    try {
      if (!outputQty || !Number.isFinite(outputQty) || outputQty <= 0) throw new Error("Invalid recipe output quantity");
      plan = await planWith(load, id => outputs.get(id) ?? null, availableForJob, job.build_id, remaining / outputQty);
    }
    catch {
      issues.set(`recipe:${job.build_id}`, "Its recipe cannot be planned; check its sub-assemblies.");
      names.set(`recipe:${job.build_id}`, job.name);
      for (const row of recipes.get(job.build_id) ?? []) if (row.part_id) issues.set(row.part_id, "Its recipe cannot be planned; check its sub-assemblies.");
      continue;
    }
    for (const c of [...plan.leaves, ...plan.from_stock]) {
      if (c.optional) continue;
      const reserved = Math.min(c.quantity, reservedForJob(c.part_id));
      const heldKey = JSON.stringify([c.part_id, holdTarget("builds", "build", job.build_id)]);
      usedHolds.set(heldKey, (usedHolds.get(heldKey) ?? 0) + reserved);
      used.set(c.part_id, (used.get(c.part_id) ?? 0) + c.quantity - reserved);
      demands.push({ job_id: job.id, job_name: job.name, day: job.due_date, part_id: c.part_id, quantity: c.quantity, reserved });
    }
  }
  for (const id of issues.keys()) if (!demands.some(d => d.part_id === id)) demands.push({ job_id: "", job_name: "", day: null, part_id: id, quantity: 0 });
  return { ok: true, issue: null, items: materialOutlook(demands, deliveries, stock, today).map(row => ({ ...row, unit: typeof partFields.get(row.part_id)?.unit === "string" ? String(partFields.get(row.part_id)!.unit) : null, issue: issues.get(row.part_id) ?? null, deliveries_known: deliveriesKnown, available: issues.has(row.part_id) ? null : row.on_hand, on_hand: issues.has(row.part_id) ? null : onHand.get(row.part_id) ?? 0, remaining: issues.has(row.part_id) ? null : row.remaining, first_job: issues.has(row.part_id) ? null : row.first_job, runs_out_on: issues.has(row.part_id) ? null : row.runs_out_on, name: names.get(row.part_id) ?? row.part_id })) };
}
