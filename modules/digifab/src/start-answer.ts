// A person's answer to "check the printer": a start was sent and nothing came back (start-outcome.ts).
// Two true answers, one button each. "It is printing" keeps the bed Printing and the job running; "It did not start" gives
// the bed back and ends the job as failed. The printer reading printing settles it too (jobs-core.ts pollJob).
//
// And the other end of the same print: the printer is idle and never said how the print ended. Three true answers there.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { withdrawStart } from "./bed-state.js";
import { buildDriverById, endJob, markJobTerminal, TERMINAL } from "./jobs-core.js";
import { endIsUnknown } from "./follow-by-printer.js";
import { classify } from "./state.js";
import { refusedStart } from "./start-outcome.js";

/** The states a job is in while a start is unanswered: a send leaves it `sent`, a re-pick leaves it where it was. Never a finished one. */
const WAITING = ["sent", "assigning", "awaiting-assignment"];

export type StartAnswerOf = "printing" | "not_started";
export type SettleResult = { ok: true; status: string } | { ok: false; code: "not_found" | "not_waiting" | "printer_printing"; message: string };

/** What the printer says it is doing right now, read live; null when it cannot be read. */
export async function liveStateOf(db: Kysely<DigifabDB>, orgId: string, connectionId: string, deviceId: string): Promise<string | null> {
  try {
    const driver = await buildDriverById(db, orgId, connectionId);
    const devices = await Promise.race([driver?.listDevices() ?? Promise.resolve([]), new Promise<never>((_, no) => setTimeout(() => no(new Error("timed out")), 10_000).unref())]);
    return devices.find((d) => d.id === deviceId)?.state ?? null;
  } catch { return null; }
}

/** `readState` reads the printer's own state for "it did not start": a person who pressed it by mistake cannot give a bed back
 *  while the printer reads printing or paused. A printer that cannot be read leaves the person's word standing. */
export async function settleUnknownStart(db: Kysely<DigifabDB>, jobId: string, answer: StartAnswerOf, readState?: (job: { connection_id: string; target_device: string }) => Promise<string | null>): Promise<SettleResult> {
  const job = await db.selectFrom("digifab_jobs").select(["id", "status", "connection_id", "target_device", "start_unknown_at"]).where("id", "=", jobId).executeTakeFirst();
  if (!job) return { ok: false, code: "not_found", message: "no such job" };
  if (!job.start_unknown_at) return { ok: false, code: "not_waiting", message: "This job is not waiting for an answer about its start." };
  if (!WAITING.includes(job.status)) return { ok: false, code: "not_waiting", message: `This job is ${job.status}, so there is no start left to answer for.` };
  const now = new Date();
  if (answer === "not_started" && readState && job.connection_id && job.target_device) {
    const kind = classify((await readState({ connection_id: job.connection_id, target_device: job.target_device })) ?? "");
    if (kind === "printing" || kind === "paused") return { ok: false, code: "printer_printing", message: "The printer reads as printing right now, so Cobblr will not give its bed back. If it really did not start, stop it at the printer first." };
  }
  if (answer === "printing") {
    // The claim is the clearing of the marker: two presses settle it once.
    const r = await db.updateTable("digifab_jobs").set({ status: "printing", start_unknown_at: null, error: null, updated_at: now }).where("id", "=", jobId).where("status", "in", WAITING).where("start_unknown_at", "is not", null).executeTakeFirst();
    if (Number(r.numUpdatedRows ?? 0) === 0) return { ok: false, code: "not_waiting", message: "This job is not waiting for an answer about its start." };
    return { ok: true, status: "printing" };
  }
  const r = await db.updateTable("digifab_jobs").set({ start_unknown_at: null, updated_at: now }).where("id", "=", jobId).where("status", "in", WAITING).where("start_unknown_at", "is not", null).executeTakeFirst();
  if (Number(r.numUpdatedRows ?? 0) === 0) return { ok: false, code: "not_waiting", message: "This job is not waiting for an answer about its start." };
  if (job.connection_id && job.target_device) await withdrawStart(db, { connectionId: job.connection_id, deviceId: job.target_device }, jobId, refusedStart("a person saw that it did not start"));
  // The bed is already given back above: the job is ended as one that never reached the printer (`queued` here), so ending it
  // does not mark a bed with nothing on it as Needs clearing.
  const ended = "failed";
  await markJobTerminal(db, { ...job, status: "queued" }, ended, { error: "The printer did not start this print (confirmed by a person)." });
  return { ok: true, status: ended };
}

export type EndAnswerOf = "finished" | "failed" | "stopped";
export type EndResult = { ok: true; status: string } | { ok: false; code: "not_found" | "not_waiting" | "printer_printing"; message: string };
const STATUS_OF: Record<EndAnswerOf, "completed" | "failed" | "cancelled"> = { finished: "completed", failed: "failed", stopped: "cancelled" };
const SAID: Record<EndAnswerOf, string | null> = { finished: null, failed: "The print failed (said by a person at the printer).", stopped: "The print was stopped (said by a person at the printer)." };

/** How a print ended, by the person who looked: finished, failed or stopped. Only for a job whose printer went idle and did not say;
 *  a printer that reads printing or paused right now is refused. The end is a real one: the bed needs clearing, and the material,
 *  the price, the Make and the build follow, exactly as when a printer reports it. */
export async function settleUnknownEnd(db: Kysely<DigifabDB>, orgId: string, jobId: string, answer: EndAnswerOf, readState: (job: { connection_id: string; target_device: string }) => Promise<string | null>): Promise<EndResult> {
  const job = await db.selectFrom("digifab_jobs").selectAll().where("id", "=", jobId).executeTakeFirst();
  if (!job) return { ok: false, code: "not_found", message: "no such job" };
  if (TERMINAL.has(job.status)) return { ok: false, code: "not_waiting", message: `This job is already ${job.status}.` };
  if (!job.connection_id || !job.target_device || !endIsUnknown(job.idle_since)) return { ok: false, code: "not_waiting", message: "This job is not waiting for an answer about how it ended." };
  const kind = classify((await readState({ connection_id: job.connection_id, target_device: job.target_device })) ?? "");
  if (kind === "printing" || kind === "paused") return { ok: false, code: "printer_printing", message: `The printer reads as ${kind} right now, so this print has not ended. Stop it first if it should.` };
  const driver = await buildDriverById(db, orgId, job.connection_id);
  if (!driver) return { ok: false, code: "not_waiting", message: "This printer's connection is not there any more." };
  // The run is counted to when the printer went idle, never to when somebody said so.
  const ranSec = job.sent_at && job.idle_since ? Math.max(0, (new Date(job.idle_since).getTime() - new Date(job.sent_at).getTime()) / 1000) : null;
  const r = await endJob(db, orgId, job, driver, { status: STATUS_OF[answer], progress: answer === "finished" ? 1 : null, etaSec: null, elapsedSec: ranSec, error: SAID[answer], intervalMs: 0, saidByPerson: true });
  return { ok: true, status: r.status };
}
