// Turn a printer's bed-removal switch on or off (digifab:set-bed-removal): the handler its manifest entry names. Wired in ../families/printers/index.ts.
import { platform } from "@cobblr/platform-contract";
import { setBedRemoval, keyOf, WHICH, bedDb } from "./bed-actions.js";

export function registerSetBedRemovalAction(): void {
  platform().actions.registerHandler("digifab.set-bed-removal", async (ctx) => {
    const key = keyOf(ctx.args);
    if (!key) return WHICH;
    if (typeof ctx.args?.enabled !== "boolean") return { ok: false, error: "Say whether the removal switch is on (true) or off (false)." };
    return setBedRemoval(await bedDb(ctx.orgId), key, ctx.args.enabled, { userId: ctx.userId, byAssistant: !!ctx.byAssistant });
  });
}
