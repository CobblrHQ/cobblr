// Block, clear, skip or put back an operation (builds:change-operation): the handler its manifest entry names. Wired in ./job-actions.ts.
import { platform, requireActionEntity } from "@cobblr/platform-contract";
import { changeOperation } from "../jobs.js";
import { on, operationOf, str } from "./floor-action.js";

export function registerChangeOperationAction(): void {
  on("change-operation", async (ctx, a, db, who) => {
    const { id } = requireActionEntity(ctx);
    const to = str(a.change).toLowerCase();
    if (to !== "block" && to !== "unblock" && to !== "skip" && to !== "reopen") return { ok: false, error: "Say block, unblock, skip or reopen." };
    const job = await changeOperation(db, ctx.orgId, who, id, a.operation, to, { reason: str(a.reason) || null });
    const op = operationOf(job, a.operation);
    const said = { block: "is blocked", unblock: "is cleared", skip: "is skipped", reopen: "is back in the routing" }[to];
    return { ok: true, summary: `${op.name} on ${job.job_no} ${said}.`, data: { job: id, operation: op.id, change: to } };
  });
  platform().actions.registerUndo("builds.change-operation", (result, uctx) => {
    const d = result as { ok?: unknown; data?: { job?: string; operation?: string; change?: string } } | null;
    const back = d?.data?.change === "block" ? "unblock" : d?.data?.change === "skip" ? "reopen" : null;
    if (d?.ok !== true || !back || !d.data?.job || !d.data.operation) return null;
    return { action_id: "builds:change-operation", args: { operation: d.data.operation, change: back }, entity_kind: "builds:job", entity_id: uctx.entity?.id ?? d.data.job };
  });
}
