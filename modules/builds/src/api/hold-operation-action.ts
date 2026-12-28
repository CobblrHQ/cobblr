// Hold an operation (builds:hold-operation): the handler its manifest entry names. Wired in ./job-actions.ts.
import { platform } from "@cobblr/platform-contract";
import { changeOperation } from "../jobs.js";
import { jobHere, on, operationOf, str } from "./floor-action.js";

export function registerHoldOperationAction(): void {
  // The seam a quality hold (or any other record that must stop work) uses:
  // it names itself, and only the same name lifts it.
  on("hold-operation", async (ctx, a, db, who) => {
    const held = str(a.held_by), reason = str(a.reason), jobId = str(a.job);
    if (!/^[a-z][a-z0-9-]*:.+/.test(held)) return { ok: false, error: "Name the record that holds it, like quality:hold-id." };
    const job = await jobHere(db, jobId);
    const named = str(a.operation);
    // With no operation named, the hold goes where the work is: the first one not through.
    const op = named ? operationOf(job, named) : job.operations.find((o) => o.status !== "done" && o.status !== "skipped");
    if (!op) return { ok: false, error: `${job.job_no} has no operation left to hold.` };
    await changeOperation(db, ctx.orgId, who, jobId, op.id, "block", { reason: reason || "On hold", blocked_by: held });
    return { ok: true, summary: `${op.name} on ${job.job_no} is on hold.`, data: { job: jobId, operation: op.id, held_by: held, was_blocked: op.status === "blocked" } };
  });
  // UNDO: only this hold, by its own name, is lifted, and only while it is still what blocks the operation.
  platform().actions.registerUndo("builds.hold-operation", (result) => {
    const d = result as { ok?: unknown; data?: { job?: string; operation?: string; held_by?: string; was_blocked?: boolean } } | null;
    // Over another block there is no way back: lifting this one would let that one go too.
    if (d?.ok !== true || !d.data?.job || !d.data.operation || !d.data.held_by || d.data.was_blocked) return null;
    return { action_id: "builds:release-operation-hold", args: { job: d.data.job, operation: d.data.operation, held_by: d.data.held_by } };
  });
}
