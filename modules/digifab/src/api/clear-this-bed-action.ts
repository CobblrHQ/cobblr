// Run a printer's own bed-removal procedure (digifab:clear-this-bed): the handler its manifest entry names. Wired in ../families/printers/index.ts.
import { platform } from "@cobblr/platform-contract";
import { runClearThisBed, keyOf, WHICH, bedDb } from "./bed-actions.js";

export function registerClearThisBedAction(): void {
  platform().actions.registerHandler("digifab.clear-this-bed", async (ctx) => {
    const key = keyOf(ctx.args);
    if (!key) return WHICH;
    return runClearThisBed(await bedDb(ctx.orgId), ctx.orgId, key);
  });
}
