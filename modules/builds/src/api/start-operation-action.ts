// Start an operation (builds:start-operation): the handler its manifest entry names. Wired in ./job-actions.ts.
import { requireActionEntity } from "@cobblr/platform-contract";
import { startOperation } from "../jobs.js";
import { on, operationOf, str } from "./floor-action.js";

export function registerStartOperationAction(): void {
  on("start-operation", async (ctx, a, db, who) => {
    const { id } = requireActionEntity(ctx);
    const job = await startOperation(db, ctx.orgId, who, id, a.operation, str(a.kind).toLowerCase() === "setup" ? "setup" : "labor");
    return { ok: true, summary: `${who.workerName ? `${who.workerName} started` : "Started"} ${operationOf(job, a.operation).name} on ${job.job_no}.`, data: { job: id, operation: operationOf(job, a.operation).id } };
  });
}
