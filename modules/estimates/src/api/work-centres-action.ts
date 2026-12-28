// List work centres (estimates:work-centres): the handler its manifest entry names. Wired in ./index.ts.
import { platform } from "@cobblr/platform-contract";
import { workCentres } from "../work-centres.js";
import { answered } from "./answered.js";

export function registerWorkCentresAction(): void {
  platform().actions.registerHandler("estimates.work-centres", answered(null, async ({ db, args }) => ({ items: await workCentres(db, { activeOnly: args.active_only === true || args.active_only === "true" }) })));
}
