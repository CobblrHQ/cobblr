import { platform } from "@cobblr/platform-contract";
import { reportWork } from "../work.js";
import { onAction, readArgs } from "./action.js";
import { WorkInput } from "./receipts.js";

export function registerReportWorkAction(): void {
  onAction("report-work", async (ctx, db, args) => reportWork(db, ctx.orgId, ctx.userId, readArgs(WorkInput, args)));
  platform().actions.registerUndo("customer-material.report-work", (result) => {
    const r = result as { ok?: unknown; repeated?: unknown; move_ids?: unknown } | null;
    return r?.ok === true && r.repeated === false && Array.isArray(r.move_ids) ? { action_id: "customer-material:undo-work", args: { move_ids: JSON.stringify(r.move_ids) } } : null;
  });
}
