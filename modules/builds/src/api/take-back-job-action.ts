// Take a new job back (builds:take-back-job): the handler its manifest entry names. Wired in ./job-actions.ts.
import { takeBackJob } from "../jobs.js";
import { on, str } from "./floor-action.js";

export function registerTakeBackJobAction(): void {
  on("take-back-job", async (ctx, a, db, who) => {
    const job = await takeBackJob(db, ctx.orgId, who, str(a.job));
    return { ok: true, summary: `${job.job_no} is cancelled.`, data: { job: job.id } };
  });
}
