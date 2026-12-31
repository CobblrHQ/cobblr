// A person marks a printer's bed clear (digifab:mark-bed-clear): the handler its manifest entry names. Wired in ../families/printers/index.ts.
import { platform } from "@cobblr/platform-contract";
import { markBedClear, keyOf, WHICH, bedDb, freshReadingOf } from "./bed-actions.js";

export function registerMarkBedClearAction(): void {
  platform().actions.registerHandler("digifab.mark-bed-clear", async (ctx) => {
    const key = keyOf(ctx.args);
    if (!key) return WHICH;
    const db = await bedDb(ctx.orgId);
    return markBedClear(db, key, { userId: ctx.userId, byAssistant: !!ctx.byAssistant, screen: ctx.screen?.name ?? null, fresh: freshReadingOf(db, ctx.orgId, key) });
  });
}
