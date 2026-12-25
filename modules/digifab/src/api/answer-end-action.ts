// Say how a print ended when its printer did not (digifab:answer-end): the handler its manifest entry names. Wired in ./index.ts.
// The same answer as the queue's three buttons (POST /jobs/:id/end-answer). It records what a person saw at the printer; it sends nothing.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { liveStateOf, settleUnknownEnd, type EndAnswerOf } from "../start-answer.js";
import { findJob } from "./job-lookup.js";

const ANSWERS: readonly EndAnswerOf[] = ["finished", "failed", "stopped"];

export function registerAnswerEndAction(): void {
  platform().actions.registerHandler("digifab.answer-end", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const job = await findJob(db, ctx.args?.job);
    if ("error" in job) return { ok: false, error: job.error };
    const answer = ANSWERS.find((a) => a === ctx.args?.answer);
    if (!answer) return { ok: false, error: "Say how it ended: \"finished\", \"failed\" or \"stopped\"." };
    const r = await settleUnknownEnd(db, ctx.orgId, job.id, answer, (j) => liveStateOf(db, ctx.orgId, j.connection_id, j.target_device));
    if (!r.ok) return { ok: false, error: r.message };
    return { ok: true, summary: `${job.file_ref} is recorded as ${answer}. Its bed needs clearing.`, data: { job: job.id, status: r.status } };
  });
}
