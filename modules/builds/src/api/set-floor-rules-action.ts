// Set the floor rules (builds:set-floor-rules): the handler its manifest entry names. Wired in ./job-actions.ts.
import { saveFloorPolicy } from "../jobs.js";
import { amount, on, read, str, yes } from "./floor-action.js";
import { RulesBody } from "./jobs.js";

export function registerSetFloorRulesAction(): void {
  on("set-floor-rules", async (_ctx, a, db) => {
    // "none" lifts the scrap limit; leaving it out keeps the one there is.
    const limit = a.scrap_limit_pct === null || str(a.scrap_limit_pct).toLowerCase() === "none" ? { scrap_limit_pct: null } : { scrap_limit_pct: amount(a.scrap_limit_pct) };
    const change = read(RulesBody, { allow_out_of_sequence: yes(a.allow_out_of_sequence), over_report_pct: amount(a.over_report_pct), ...limit });
    const p = await saveFloorPolicy(db, change);
    return { ok: true, summary: `Operations ${p.allow_out_of_sequence ? "may start out of order" : "go in order"}, may report ${p.over_report_pct}% over, and ${p.scrap_limit_pct == null ? "have no scrap limit" : `stop past ${p.scrap_limit_pct}% scrap`}.`, data: p };
  });
}
