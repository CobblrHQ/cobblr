// Reopen this job (estimates:reopen-job): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { reopenJob } from "../jobs.js";
import { answered } from "./answered.js";

export function registerReopenJobAction(): void {
  platform().actions.registerHandler("estimates.reopen-job", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id }) => ({ summary: `${(await reopenJob(db, who, id)).number} is open again.` })));
}
