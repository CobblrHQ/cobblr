// Customer declined (estimates:decline-estimate): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { declineEstimate } from "../estimates.js";
import { answered } from "./answered.js";

export function registerDeclineEstimateAction(): void {
  platform().actions.registerHandler("estimates.decline-estimate", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id }) => {
    const e = await declineEstimate(db, who, id);
    return { summary: `${e.number} is declined, and its draft order is cancelled.` };
  }));
}
