// Lift a hold (builds:release-operation-hold): the handler its manifest entry names. Wired in ./job-actions.ts.
import { changeOperation } from "../jobs.js";
import { jobHere, on, str } from "./floor-action.js";

export function registerReleaseOperationHoldAction(): void {
  on("release-operation-hold", async (ctx, a, db, who) => {
    const jobId = str(a.job), held = str(a.held_by), only = str(a.operation);
    const job = await jobHere(db, jobId);
    const mine = job.operations.filter((o) => o.status === "blocked" && o.blocked_by === held && (!only || o.id === only));
    if (!mine.length) return { ok: false, error: `Nothing on ${job.job_no} is held by that.` };
    for (const op of mine) await changeOperation(db, ctx.orgId, who, jobId, op.id, "unblock", { reason: str(a.reason) || null, blocked_by: held });
    return { ok: true, summary: `${mine.map((o) => o.name).join(", ")} on ${job.job_no} can go on.`, data: { job: jobId } };
  });
}
