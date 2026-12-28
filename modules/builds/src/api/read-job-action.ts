// Read a job (builds:read-job): the handler its manifest entry names. Wired in ./job-actions.ts.
import { requireActionEntity } from "@cobblr/platform-contract";
import { readJobNow } from "../jobs.js";
import { jobHere, on } from "./floor-action.js";

export function registerReadJobAction(): void {
  on("read-job", async (ctx, _a, db) => {
    const id = requireActionEntity(ctx).id;
    const job = (await readJobNow(db, ctx.orgId, id)) ?? (await jobHere(db, id));
    return { ok: true, summary: `${job.job_no}: ${job.made} of ${job.qty} ${job.part} made.${job.stopped ? ` ${job.stopped.sentence}` : ""}`, data: job };
  });
}
