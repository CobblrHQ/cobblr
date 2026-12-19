// A person marks a printer's bed clear (digifab:mark-bed-clear): the handler its manifest entry names. Wired in ../families/printers/index.ts.
import { platform } from "@cobblr/platform-contract";
import { markBedClear, keyOf, WHICH, bedDb } from "./bed-actions.js";

export function registerMarkBedClearAction(): void {
  platform().actions.registerHandler("digifab.mark-bed-clear", async (ctx) => {
    const key = keyOf(ctx.args);
    if (!key) return WHICH;
    return markBedClear(await bedDb(ctx.orgId), key, { userId: ctx.userId, byAssistant: !!ctx.byAssistant });
  });
}
