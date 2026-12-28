// Split a job (builds:split-job): the handler its manifest entry names. Wired in ./job-actions.ts.
import { requireActionEntity } from "@cobblr/platform-contract";
import { splitJob } from "../jobs.js";
import { amount, on, read, str } from "./floor-action.js";
import { SplitBody } from "./jobs.js";

export function registerSplitJobAction(): void {
  on("split-job", async (ctx, a, db, who) => {
    const { id } = requireActionEntity(ctx);
    const s = read(SplitBody, { operation: str(a.operation), qty: amount(a.qty), reason: str(a.reason), back_to: str(a.back_to), rework_step: str(a.rework_step) });
    const { portion } = await splitJob(db, ctx.orgId, who, id, s);
    return { ok: true, summary: `${portion.job_no} carries ${portion.qty} on by itself, next at ${portion.operations[0]?.name}.`, data: { job: portion.id, job_no: portion.job_no, from: id } };
  });
}
