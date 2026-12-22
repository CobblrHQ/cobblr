// Say how a start nobody answered turned out (digifab:answer-start): the handler its manifest entry names. Wired in ./index.ts.
// The same answer as the queue's two buttons (POST /jobs/:id/start-answer). It records what a person saw at the printer; it sends nothing.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { liveStateOf, settleUnknownStart } from "../start-answer.js";
import { findJob } from "./job-lookup.js";

export function registerAnswerStartAction(): void {
  platform().actions.registerHandler("digifab.answer-start", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const job = await findJob(db, ctx.args?.job);
    if ("error" in job) return { ok: false, error: job.error };
    const answer = ctx.args?.answer === "printing" || ctx.args?.answer === "not_started" ? ctx.args.answer : null;
    if (!answer) return { ok: false, error: "Say what you saw at the printer: \"printing\" or \"not_started\"." };
    const r = await settleUnknownStart(db, job.id, answer, (j) => liveStateOf(db, ctx.orgId, j.connection_id, j.target_device));
    if (!r.ok) return { ok: false, error: r.message };
    return { ok: true, summary: answer === "printing" ? `${job.file_ref} is recorded as printing.` : `${job.file_ref} is recorded as not started, and its printer's bed is free again.`, data: { job: job.id, status: r.status } };
  });
}
