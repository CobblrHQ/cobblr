// Stop working on an operation (builds:pause-operation): the handler its manifest entry names. Wired in ./job-actions.ts.
import { requireActionEntity } from "@cobblr/platform-contract";
import { pauseOperation } from "../jobs.js";
import { on, operationOf, str } from "./floor-action.js";

export function registerPauseOperationAction(): void {
  on("pause-operation", async (ctx, a, db, who) => {
    const { id } = requireActionEntity(ctx);
    const job = await pauseOperation(db, ctx.orgId, who, id, a.operation, str(a.reason) || null);
    const op = operationOf(job, a.operation);
    return { ok: true, summary: op.working.length ? `Stopped your time on ${op.name}; others are still on it.` : `${op.name} on ${job.job_no} is paused.`, data: { job: id, operation: op.id } };
  });
}
