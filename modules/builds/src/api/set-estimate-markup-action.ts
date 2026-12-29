import { EstimateMarkup, saveEstimateMarkup } from "../estimate-settings.js";
import { amount, on, read } from "./floor-action.js";

export function registerSetEstimateMarkupAction(): void {
  on("set-estimate-markup", async (_ctx, args, db) => {
    const saved = await saveEstimateMarkup(db, read(EstimateMarkup, { markup_pct: amount(args.markup_pct) }));
    return { ok: true, summary: "New estimates will start with the shop's usual markup.", data: { id: "estimate-defaults", ...saved } };
  });
}
