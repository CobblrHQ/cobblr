// Release to the floor (builds:release-job): the handler its manifest entry names. Wired in ./job-actions.ts.
import { requireActionEntity } from "@cobblr/platform-contract";
import { releasePlan } from "../jobs.js";
import { findPlan } from "./build-steps.js";
import { on, read } from "./floor-action.js";
import { ReleaseBody } from "./jobs.js";

export function registerReleaseJobAction(): void {
  on("release-job", async (ctx, a, db, who) => {
    const build = requireActionEntity(ctx);
    const plan = await findPlan(db, build.id, a.plan);
    if ("error" in plan) return { ok: false, error: plan.error };
    const { plan: _plan, worker_id: _w, ...rest } = a;
    const job = await releasePlan(db, ctx.orgId, who, plan.id, read(ReleaseBody, rest));
    return { ok: true, summary: `${job.job_no} is on the floor, starting at ${job.operations[0]?.name}.`, data: { job: job.id, job_no: job.job_no } };
  });
}
