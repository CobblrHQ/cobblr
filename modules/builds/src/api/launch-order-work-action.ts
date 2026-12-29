import { launchOrderWork, type LaunchLine } from "../order-work-launch.js";
import { releaseDue } from "../release-changes.js";
import { platform, readJsonArg } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "../db.js";

export function registerLaunchOrderWorkAction(): void {
  platform().actions.registerHandler("builds.launch-order-work", async ctx => {
    const args = ctx.args ?? {};
    const lines = readJsonArg(args, "lines");
    if (!Array.isArray(lines) || !lines.length || lines.length > 500 || lines.some(l => !l || typeof l.id !== "string" || typeof l.qty !== "number" || (l.part_id !== null && typeof l.part_id !== "string"))) return { ok: false, error: "Choose up to 500 order lines with parts and quantities." };
    if (typeof args.source_kind !== "string" || typeof args.source_id !== "string") return { ok: false, error: "Name the order this work is for." };
    const db = await platform().tenants.getDb(ctx.orgId) as Kysely<BuildsDB>;
    await releaseDue(db, ctx.orgId);
    const result = await launchOrderWork(db, args.source_kind, args.source_id, lines as LaunchLine[], typeof args.due_date === "string" ? args.due_date : null);
    // event-loss-ok: The recipe, schedule and counts are stored and execution reads them directly; this optional planning notice does not move stock or record time.
    for (const item of result.items) if (item.planned_id && !item.reused) await platform().events.emit("builds.planned.created", { orgId: ctx.orgId, plannedId: item.planned_id, buildId: item.build_id, sourceKind: args.source_kind, sourceId: args.source_id });
    return result;
  });
}
