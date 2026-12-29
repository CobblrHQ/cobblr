import { estimateMarkup } from "../estimate-settings.js";
import { on } from "./floor-action.js";

export function registerEstimateMarkupAction(): void {
  on("estimate-markup", async (_ctx, _args, db) => ({ ok: true, summary: "The shop default for new estimates.", data: { id: "estimate-defaults", ...(await estimateMarkup(db)) } }));
}
