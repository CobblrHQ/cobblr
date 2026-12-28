// Cancel this job (estimates:cancel-job): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { cancelJob } from "../jobs.js";
import { answered } from "./answered.js";

export function registerCancelJobAction(): void {
  platform().actions.registerHandler("estimates.cancel-job", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id }) => ({ summary: `${(await cancelJob(db, who, id)).number} is cancelled and off the schedule.` })));
}
