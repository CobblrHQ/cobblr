// New version (estimates:new-version): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { newVersion } from "../estimates.js";
import { answered } from "./answered.js";

export function registerNewVersionAction(): void {
  platform().actions.registerHandler("estimates.new-version", answered((ctx) => requireActionEntity(ctx).id, async ({ db, who, id }) => {
    const e = await newVersion(db, who, id);
    return { summary: `${e.number} version ${e.version} is open to change.`, data: { estimate_id: e.id } };
  }));
}
