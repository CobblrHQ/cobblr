// Put on hold (quality:place-hold): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { placeHold } from "../holds.js";
import { holdNumber } from "../rules.js";
import { count, text } from "../subject.js";
import { qualityDb, subjectOf } from "./subject-of.js";

export function registerPlaceHoldAction(): void {
  platform().actions.registerHandler("quality.place-hold", async (ctx) => {
    const s = await subjectOf(ctx.orgId, requireActionEntity(ctx));
    const reason = text(ctx.args?.reason, 500);
    if (!reason) return { ok: false, error: "Say why it is on hold." };
    const h = await placeHold(await qualityDb(ctx.orgId), ctx.orgId, ctx.userId, s, { reason, qty: count(ctx.args?.qty, "How many to hold"), lot: text(ctx.args?.lot, 120) });
    const what = h.lot ? `lot ${h.lot} of ${s.title}` : h.qty ? `${Number(h.qty)} of ${s.title}` : s.title;
    return { ok: true, summary: `${holdNumber(h.number)}: ${what} is on hold.`, data: { hold: h.id } };
  });
}
