// Print a job's traveler on a printer this workspace has: this module makes the
// sheet, core-print owns the printer.
import { ActionRefusal, platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "./db.js";
import { readJob } from "./jobs.js";
import { travelerLeaves } from "./traveler.js";

// core-print's queue, known by name and never imported (labels prints the same way).
const DISPATCH_QUEUE = "core-print.dispatch";

export interface Printed { job_no: string; printer: string; ready: boolean; print_job: string }

export async function printTraveler(db: Kysely<BuildsDB>, orgId: string, userId: string | null, jobId: string, o: { base: string; slug: string; printer?: string | null }): Promise<Printed> {
  const job = await readJob(db, jobId);
  if (!job) throw new ActionRefusal("That job is not here.");
  const answer = (await platform().actions.invoke("core-print:test-printer", {
    orgId, userId, scope: "workspace",
    event: { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
    args: { printer: o.printer?.trim() ?? "" },
  }).catch(() => null)) as { ok?: boolean; error?: string; data?: { printer?: string; name?: string; ready?: boolean } } | null;
  if (!answer?.ok || !answer.data?.printer) throw new ActionRefusal(answer?.error ?? "No printer is set up here. Download the traveler and print it from this device, or connect a printer.");
  const pdf = await travelerLeaves(orgId, job, o, "Print");
  const print_job = await platform().queue.enqueue({
    orgId, queue: DISPATCH_QUEUE,
    payload: { printerId: answer.data.printer, documentBase64: Buffer.from(pdf).toString("base64"), filename: `traveler-${job.job_no}.pdf`, contentType: "application/pdf", jobName: `Traveler ${job.job_no}` },
  });
  return { job_no: job.job_no, printer: answer.data.name ?? "the printer", ready: answer.data.ready !== false, print_job };
}

export const printedSentence = (p: Printed): string => (p.ready ? `The traveler for ${p.job_no} is on its way to ${p.printer}.` : `${p.printer} is not answering. The traveler for ${p.job_no} prints once it does, or not at all if it stays off.`);
