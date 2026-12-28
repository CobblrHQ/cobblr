// Close short (builds:close-job-short): the handler its manifest entry names. Wired in ./job-actions.ts.
import { requireActionEntity } from "@cobblr/platform-contract";
import { closeShort } from "../jobs.js";
import { on, str } from "./floor-action.js";

export function registerCloseJobShortAction(): void {
  on("close-job-short", async (ctx, a, db, who) => {
    const { id } = requireActionEntity(ctx);
    const job = await closeShort(db, ctx.orgId, who, id, str(a.reason));
    return { ok: true, summary: `${job.job_no} is closed with ${job.made} of ${job.qty} made.`, data: { job: id } };
  });
}
