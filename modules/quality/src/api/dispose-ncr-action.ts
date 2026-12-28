// Decide what happens to nonconforming work (quality:dispose-ncr): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { disposeNcr } from "../ncrs.js";
import { DISPOSITIONS, type Disposition } from "../rules.js";
import { count, text } from "../subject.js";
import { qualityDb } from "./subject-of.js";

export function registerDisposeNcrAction(): void {
  platform().actions.registerRecordCheck("quality:dispose-ncr", async ({ orgId, entity }) => {
    const n = await (await qualityDb(orgId)).selectFrom("quality_ncrs").select(["status", "disposition_done"]).where("id", "=", entity.id).executeTakeFirst();
    if (n?.status === "closed") return "This report is closed.";
    return n?.status === "dispositioned" && n.disposition_done ? "This report is already decided." : null;
  });
  platform().actions.registerHandler("quality.dispose-ncr", async (ctx) => {
    const a = ctx.args ?? {};
    const disposition = (text(a.disposition) ?? "").toLowerCase().replace(/[\s-]+/g, "_") as Disposition;
    if (!DISPOSITIONS.includes(disposition)) return { ok: false, error: "Decide one of: use as is, rework, return to vendor, scrap." };
    const out = await disposeNcr(await qualityDb(ctx.orgId), ctx.orgId, ctx.userId, requireActionEntity(ctx).id, { disposition, qty: count(a.qty, "How many"), step: text(a.step, 180), job: text(a.job, 100), note: text(a.note) });
    return { ok: true, summary: out.said, data: { ncr: out.ncr.id, disposition } };
  });
}
