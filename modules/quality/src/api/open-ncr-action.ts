// Report nonconforming work (quality:open-ncr): the handler its manifest entry names. Wired in ./index.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { holdPlaced, placeHoldIn } from "../holds.js";
import { ncrOpened, openNcrIn } from "../ncrs.js";
import { holdNumber, ncrNumber } from "../rules.js";
import { count, isStock, text } from "../subject.js";
import { qualityDb, subjectOf } from "./subject-of.js";

export function registerOpenNcrAction(): void {
  platform().actions.registerHandler("quality.open-ncr", async (ctx) => {
    const s = await subjectOf(ctx.orgId, requireActionEntity(ctx));
    const a = ctx.args ?? {};
    const title = text(a.title, 300);
    if (!title) return { ok: false, error: "Say what is wrong." };
    const source = a.customer_return === true || a.customer_return === "true" ? ("customer_return" as const) : ("manual" as const);
    const qty = count(a.qty, "How many");
    const lot = text(a.lot, 120);
    const hold = !(a.hold === false || a.hold === "false");
    const db = await qualityDb(ctx.orgId);
    const out = await platform().activity.transaction(ctx.orgId, db, async (trx, log) => {
      const n = await openNcrIn(trx as typeof db, log, ctx.orgId, ctx.userId, s, { title, description: text(a.description, 5_000), source, step: text(a.step, 200), lot, qty });
      const h = hold ? await placeHoldIn(trx as typeof db, log, ctx.orgId, ctx.userId, s, { reason: title, ncr_id: n.id, ...(isStock(s) ? { lot, qty } : {}) }) : null;
      return { n, h };
    });
    await ncrOpened(ctx.orgId, out.n, db);
    if (out.h) await holdPlaced(ctx.orgId, out.h, db);
    return { ok: true, summary: `${ncrNumber(out.n.number)} opened on ${s.title}.${out.h ? ` It is on hold (${holdNumber(out.h.number)}).` : ""}`, data: { ncr: out.n.id, hold: out.h?.id ?? null } };
  });
}
