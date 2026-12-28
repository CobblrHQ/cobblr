// How a job is going (estimates:job-progress): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { countOf } from "@cobblr/platform-contract/plural";
import { getJob, jobProgress } from "../jobs.js";
import { answered } from "./answered.js";

export function registerJobProgressAction(): void {
  platform().actions.registerHandler("estimates.job-progress", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id }) => {
    const job = await getJob(db, id);
    const p = await jobProgress(db, who, job);
    return { job: { id: job.id, number: job.number, status: job.status, qty: Number(job.qty), due_date: job.due_date, currency: job.currency }, ...p, summary: `${job.number}: ${p.steps_done} of ${countOf(p.steps, "step")} done.` };
  }));
}
