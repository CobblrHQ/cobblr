// What is next on the floor (builds:floor-queue): the handler its manifest entry names. Wired in ./job-actions.ts.
import { countOf } from "@cobblr/platform-contract/plural";
import { floorQueue, nameWorking, queueFor, withStops } from "../jobs.js";
import { on, str, yes } from "./floor-action.js";

export function registerFloorQueueAction(): void {
  on("floor-queue", async (ctx, a, db, who) => {
    const f = { work_centre: str(a.work_centre) || null, include_waiting: yes(a.include_waiting) === true };
    const q = who.workerId || yes(a.mine) === true ? await queueFor(db, ctx.orgId, who, f) : await floorQueue(db, f);
    await nameWorking(ctx.orgId, q.items.map((i) => i.operation));
    return { ok: true, summary: `${countOf(q.items.length, "operation")} on the floor${str(a.work_centre) ? ` at ${str(a.work_centre)}` : ""}.`, data: { ...q, items: await withStops(db, ctx.orgId, q.items, (i) => i.job_id) } };
  });
}
