// Copy to a new estimate (estimates:copy-estimate): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { copyEstimate } from "../estimates.js";
import { answered } from "./answered.js";

export function registerCopyEstimateAction(): void {
  platform().actions.registerHandler("estimates.copy-estimate", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id }) => {
    const e = await copyEstimate(db, who, id);
    return { summary: `Copied to ${e.number}.`, data: { estimate_id: e.id } };
  }));
}
