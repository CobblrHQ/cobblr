// Stop a person's operation timers when they clock out (builds:stop-worker-timers): the handler its manifest entry names. Wired in ./job-actions.ts.
import { ActionRefusal } from "@cobblr/platform-contract";
import { stopWorkerTimers } from "../jobs.js";
import { on, str } from "./floor-action.js";

export function registerStopWorkerTimersAction(): void {
  on("stop-worker-timers", async (ctx, a, db, who) => {
    const worker = str(a.worker_id);
    if (!worker) throw new ActionRefusal("Say whose timers stop.");
    const at = str(a.at) ? new Date(str(a.at)) : new Date();
    if (Number.isNaN(at.getTime())) throw new ActionRefusal("at: give the time as an ISO date and time with its offset.");
    const stopped = await stopWorkerTimers(db, ctx.orgId, who, worker, at);
    return {
      ok: true,
      summary: stopped.length ? `Stopped ${stopped.map((s) => `${s.operation} on ${s.job_no} (${s.minutes} min)`).join(", ")}.` : "No operation timers were running.",
      data: { stopped },
    };
  });
}
