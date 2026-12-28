// Release a hold (quality:release-hold): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { releaseHold } from "../holds.js";
import { holdNumber } from "../rules.js";
import { text } from "../subject.js";
import { qualityDb } from "./subject-of.js";

export function registerReleaseHoldAction(): void {
  platform().actions.registerRecordCheck("quality:release-hold", async ({ orgId, entity }) => {
    const h = await (await qualityDb(orgId)).selectFrom("quality_holds").select("status").where("id", "=", entity.id).executeTakeFirst();
    return h?.status === "released" ? "It is already released." : null;
  });
  platform().actions.registerHandler("quality.release-hold", async (ctx) => {
    const h = await releaseHold(await qualityDb(ctx.orgId), ctx.orgId, ctx.userId, requireActionEntity(ctx).id, text(ctx.args?.note));
    return { ok: true, summary: `${holdNumber(h.number)} released: ${h.subject_title} may be used again, unless another hold is on it.`, data: { hold: h.id } };
  });
}
