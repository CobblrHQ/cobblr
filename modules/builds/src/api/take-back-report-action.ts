// Take a count back (builds:take-back-report): the handler its manifest entry names. Wired in ./job-actions.ts.
import { readListArg, requireActionEntity } from "@cobblr/platform-contract";
import { takeBackReport } from "../jobs.js";
import { on } from "./floor-action.js";

export function registerTakeBackReportAction(): void {
  on("take-back-report", async (ctx, a, db, who) => {
    const { id } = requireActionEntity(ctx);
    const job = await takeBackReport(db, ctx.orgId, who, id, readListArg(a, "report"));
    return { ok: true, summary: `Took that count back from ${job.job_no}.`, data: { job: id } };
  });
}
