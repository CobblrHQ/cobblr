// Record what happened to a print's parts (digifab:record-part-outcomes): the handler its manifest entry names. Wired in ../families/printers/index.ts.
import { platform } from "@cobblr/platform-contract";
import { recordPartsFor, text, keyOf, WHICH, bedDb } from "./bed-actions.js";

export function registerRecordPartOutcomesAction(): void {
  platform().actions.registerHandler("digifab.record-part-outcomes", async (ctx) => {
    const key = keyOf(ctx.args);
    if (!key) return WHICH;
    const pictures = Array.isArray(ctx.args?.pictures) ? (ctx.args!.pictures as unknown[]).filter((p): p is string => typeof p === "string") : undefined;
    return recordPartsFor(await bedDb(ctx.orgId), key, { jobId: text(ctx.args?.job_id) || null, parts: ctx.args?.parts, outcome: ctx.args?.outcome, pictures }, { userId: ctx.userId, byAssistant: !!ctx.byAssistant });
  });
}
