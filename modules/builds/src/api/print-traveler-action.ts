// Print the traveler (builds:print-traveler): the handler its manifest entry names. Wired in ./job-actions.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { publicBaseUrl } from "@cobblr/platform-contract/public-url";
import { printedSentence, printTraveler } from "../print-traveler.js";
import { on, str } from "./floor-action.js";

export function registerPrintTravelerAction(): void {
  on("print-traveler", async (ctx, a, db) => {
    const org = await platform().orgs.get(ctx.orgId);
    const base = publicBaseUrl() || (ctx.origin ?? "").replace(/\/+$/, "");
    if (!org || !base) return { ok: false, error: "This instance has no public address set, so the codes on a traveler would not open. Print it from the job's page." };
    const out = await printTraveler(db, ctx.orgId, ctx.userId, requireActionEntity(ctx).id, { base, slug: org.slug, printer: str(a.printer) || null });
    return { ok: true, summary: printedSentence(out), data: out };
  });
}
