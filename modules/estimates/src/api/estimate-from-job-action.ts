// Estimate from this job (estimates:estimate-from-job): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { estimateFromJob } from "../estimates.js";
import { answered } from "./answered.js";

export function registerEstimateFromJobAction(): void {
  platform().actions.registerHandler("estimates.estimate-from-job", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id }) => {
    const e = await estimateFromJob(db, who, id);
    const learned = e.copied_from?.learned ?? [];
    return { summary: `${e.number} is made from that job.${learned.length ? ` Its real figures were used for ${learned.join(", ")}.` : " Nothing was logged on it, so the estimated figures stand."}`, data: { estimate_id: e.id } };
  }));
}
