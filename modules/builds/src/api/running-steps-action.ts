// Who is working on what right now (builds:running-steps): the handler its manifest entry names. Wired in ./job-actions.ts.
import { countOf } from "@cobblr/platform-contract/plural";
import { runningSteps } from "../jobs.js";
import { on } from "./floor-action.js";

export function registerRunningStepsAction(): void {
  on("running-steps", async (_ctx, _a, db) => {
    const running = await runningSteps(db);
    return { ok: true, summary: `${countOf(running.length, "operation")} running.`, data: { running } };
  });
}
