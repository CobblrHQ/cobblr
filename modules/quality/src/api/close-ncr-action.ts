// Close a nonconformance report (quality:close-ncr): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { closeNcr } from "../ncrs.js";
import { ncrNumber } from "../rules.js";
import { text } from "../subject.js";
import { qualityDb } from "./subject-of.js";

export function registerCloseNcrAction(): void {
  platform().actions.registerRecordCheck("quality:close-ncr", async ({ orgId, entity }) => {
    const n = await (await qualityDb(orgId)).selectFrom("quality_ncrs").select("status").where("id", "=", entity.id).executeTakeFirst();
    if (n?.status === "closed") return "This report is already closed.";
    return n?.status === "open" ? "Decide what happens to it first." : null;
  });
  platform().actions.registerHandler("quality.close-ncr", async (ctx) => {
    const n = await closeNcr(await qualityDb(ctx.orgId), ctx.orgId, ctx.userId, requireActionEntity(ctx).id, { cause: text(ctx.args?.cause, 300), corrective_action: text(ctx.args?.corrective_action) });
    return { ok: true, summary: `${ncrNumber(n.number)} closed. Cause: ${n.cause}.`, data: { ncr: n.id } };
  });
}
