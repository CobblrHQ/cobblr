// Report pieces (builds:report-operation): the handler its manifest entry names. Wired in ./job-actions.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { reportOperation, reportSentence } from "../jobs.js";
import { amount, on, operationOf, read, str } from "./floor-action.js";
import { ReportBody } from "./jobs.js";

export function registerReportOperationAction(): void {
  on("report-operation", async (ctx, a, db, who) => {
    const { id } = requireActionEntity(ctx);
    const { good, scrap, rework, reason, request_key } = read(ReportBody, { good: amount(a.good), scrap: amount(a.scrap), rework: amount(a.rework), reason: str(a.reason), request_key: str(a.request_key) });
    const counts = { good: good ?? 0, scrap: scrap ?? 0, rework: rework ?? 0, reason, request_key };
    const out = await reportOperation(db, ctx.orgId, who, id, a.operation, counts);
    return { ok: true, summary: reportSentence(counts, operationOf(out.job, a.operation), out.job), data: { job: id, report: out.repeated ? [] : out.report } };
  });
  platform().actions.registerUndo("builds.report-operation", (result, uctx) => {
    const d = result as { ok?: unknown; data?: { job?: string; report?: string[] } } | null;
    if (d?.ok !== true || !d.data?.job || !d.data.report?.length) return null;
    return { action_id: "builds:take-back-report", args: { report: d.data.report }, entity_kind: "builds:job", entity_id: uctx.entity?.id ?? d.data.job };
  });
}
