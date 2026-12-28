// Plan its routing in Builds (estimates:plan-job): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { getJob, planRun } from "../jobs.js";
import { Refusal } from "../refusal.js";
import { answered } from "./answered.js";

export function registerPlanJobAction(): void {
  platform().actions.registerHandler("estimates.plan-job", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id }) => {
    const r = await planRun(db, who, id);
    if (!r.ok) throw new Refusal(r.code, r.message, 409, r.module);
    const job = await getJob(db, id);
    return { summary: `${job.number} is on the schedule in Builds.`, data: { build_id: job.build_id } };
  }));
}
