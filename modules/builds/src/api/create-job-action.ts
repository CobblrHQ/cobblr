// New job (builds:create-job): the handler its manifest entry names. Wired in ./job-actions.ts.
import { platform } from "@cobblr/platform-contract";
import { createJob } from "../jobs.js";
import { amount, on, read } from "./floor-action.js";
import { JobBody } from "./jobs.js";

export function registerCreateJobAction(): void {
  on("create-job", async (ctx, a, db, who) => {
    const operations = typeof a.operations === "string" && a.operations.trim() ? (JSON.parse(a.operations) as unknown) : a.operations;
    const input = read(JobBody, { ...a, operations, qty: amount(a.qty), priority: amount(a.priority) });
    const { job, created } = await createJob(db, ctx.orgId, who, input);
    return { ok: true, summary: created ? `${job.job_no} is on the floor: ${job.qty} of ${job.part}, starting at ${job.operations[0]?.name}.` : `${job.job_no} is already made for that.`, data: { job: job.id, job_no: job.job_no, build: job.build_id, created } };
  });
  // UNDO: takeBackJob refuses once anybody has counted, timed, split or skipped on the job, under its own lock.
  platform().actions.registerUndo("builds.create-job", (result) => {
    const d = result as { ok?: unknown; data?: { job?: string; created?: boolean } } | null;
    // Asked twice for one record answers the job there was, which this did not make.
    if (d?.ok !== true || !d.data?.job || !d.data.created) return null;
    return { action_id: "builds:take-back-job", args: { job: d.data.job } };
  });
}
