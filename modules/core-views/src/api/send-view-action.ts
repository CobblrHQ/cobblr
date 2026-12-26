import { platform } from "@cobblr/platform-contract";
import { sendReportTo } from "../send-report.js";
import { theirView } from "./report-action-view.js";

export function registerSendViewAction(): void {
  platform().actions.registerPlanner("core-views.send-view", async (ctx) => {
    const found = await theirView(ctx);
    if ("error" in found) return found;
    return { title: `Send you the ${found.view.name} report`, lines: ["Recipient: only you, through your Scheduled reports notification channels.", "The first 30 rows you may read, with a link that checks your access again when opened. No other person receives this report."] };
  });
  platform().actions.registerHandler("core-views.send-view", async (ctx) => {
    const found = await theirView(ctx);
    if ("error" in found) return { ok: false, error: found.error };
    const out = await sendReportTo(ctx.orgId, found.view.id, found.userId);
    return out.ok ? { ok: true, summary: `Sent you the ${found.view.name} report, ${out.rows} rows.` } : { ok: false, error: out.error };
  });
}
