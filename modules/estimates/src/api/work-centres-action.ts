// List work centres (estimates:work-centres): the handler its manifest entry names. Wired in ./index.ts.
import { platform } from "@cobblr/platform-contract";
import { countOf } from "@cobblr/platform-contract/plural";
import { workCentres } from "../work-centres.js";
import { answered } from "./answered.js";

export function registerWorkCentresAction(): void {
  platform().actions.registerHandler("estimates.work-centres", answered(null, async ({ db, args, who }) => {
    const items = await workCentres(db, { who, activeOnly: args.active_only === true || args.active_only === "true" });
    return { items, summary: items.length ? `${countOf(items.length, "work centre")}: ${items.map((c) => c.name).join(", ")}.` : "No work centres yet." };
  }));
}
