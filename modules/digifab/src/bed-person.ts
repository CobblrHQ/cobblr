// A person says the bed is clear: the app's button, or an assistant call carrying their words. It moves the bed to Clear ("a person",
// or "a person, via <connection>") and records the newest print's parts as removed by that person unless something already recorded
// them. The parts never make the bed Clear: only this call, or a camera after a removal it watched, does.
//
// A bed still marked Printing (an outside print whose end nobody saw) is cleared only on the printer's own fresh word that it is
// finished, failed or idle: the stale print is ended and the bed cleared in one transaction, both in the bed history.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { confirmBedClear, readBed, recordPrintEnded, type BedKey, type ClearResult } from "./bed-state.js";
import { markJobTerminal } from "./jobs-core.js";
import { printHasPartOutcomes, recordPartOutcomes } from "./part-outcomes.js";
import { classify } from "./state.js";

/** The printer's own state read just now (never a stored one); null when it did not answer. */
export type FreshReading = () => Promise<string | null>;

/** A printer (and the maker's cloud in front of it) can go on answering with the print before for minutes after a start, so in this
 *  window "finished" says nothing about the print Cobblr just sent: a repeated "it is clear, print it" would start it twice. */
export const JUST_STARTED_MS = 10 * 60_000;

function justStarted(since: Date | string | null | undefined, now = Date.now()): string | null {
  const left = since ? new Date(since).getTime() + JUST_STARTED_MS - now : 0;
  if (!(left > 0)) return null;
  const minutes = Math.max(1, Math.ceil(left / 60_000));
  return `A print was started on this bed a few minutes ago, and a printer can take that long to say so. Look at the printer; if it is not printing, say the bed is clear again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

function refusalFor(state: string | null): { code: "printer_still_printing" | "printer_no_answer"; message: string } | { how: "finished" | "failed" } {
  if (state === null || state === "") return { code: "printer_no_answer", message: "The printer did not answer, so Cobblr cannot tell the print on this bed has ended. Try again when it answers." };
  const kind = classify(state);
  if (kind === "idle" || kind === "complete") return { how: "finished" };
  if (kind === "error") return { how: "failed" };
  return { code: "printer_still_printing", message: kind === "printing" ? "The printer says it is still printing." : `The printer says it is ${kind === "paused" ? "paused" : state}, not finished.` };
}

export async function personMarksBedClear(db: Kysely<DigifabDB>, key: BedKey, who: { userId: string | null; byAssistant?: boolean; via?: string | null; screen?: string | null; pictures?: string[]; fresh?: FreshReading }): Promise<ClearResult> {
  const before = await readBed(db, key);
  const screen = who.byAssistant ? null : who.screen ?? null;
  const confirm = (d: Kysely<DigifabDB>) => confirmBedClear(d, key, {
    by: who.byAssistant ? "person_via_assistant" : "person", userId: who.userId,
    via: who.byAssistant ? who.via ?? "assistant" : null, screen, pictures: who.pictures,
  });
  let said: ClearResult;
  if (before.state === "printing" && before.print_ref && (who.userId || screen) && who.fresh) {
    const early = justStarted(before.state_since);
    if (early) return { ok: false, code: "print_just_started", message: early, state: "printing" };
    const verdict = refusalFor(await who.fresh().catch(() => null));
    if ("code" in verdict) return { ok: false, code: verdict.code, message: verdict.message, state: "printing" };
    const ref = before.print_ref;
    const work = async (trx: Kysely<DigifabDB>): Promise<ClearResult> => {
      const cur = await readBed(trx, key);
      if (cur.state === "printing" && cur.print_ref === ref) {
        if (cur.print_kind === "observed") {
          const row = await trx.selectFrom("digifab_observed_prints").select("started_at").where("id", "=", ref).executeTakeFirst();
          await trx.updateTable("digifab_observed_prints").set({ status: verdict.how === "failed" ? "failed" : "completed", ended_at: new Date() }).where("id", "=", ref).where("ended_at", "is", null).execute();
          await recordPrintEnded(trx, key, { printRef: ref, printKind: "observed", startedAt: row?.started_at ?? null, how: verdict.how });
        } else {
          const job = await trx.selectFrom("digifab_jobs").select(["id", "status", "connection_id", "target_device"]).where("id", "=", ref).executeTakeFirst();
          if (job) await markJobTerminal(trx, job, verdict.how === "failed" ? "failed" : "completed");
        }
      }
      return confirm(trx);
    };
    said = (db as unknown as { isTransaction?: boolean }).isTransaction ? await work(db) : await db.transaction().execute(work);
  } else {
    said = await confirm(db);
  }
  if (said.ok && said.applied && before.print_ref) {
    const ref = { jobId: before.print_kind === "job" ? before.print_ref : null, observedPrintId: before.print_kind === "observed" ? before.print_ref : null };
    if (!(await printHasPartOutcomes(db, ref))) {
      await recordPartOutcomes(db, { ...ref, ...key }, { wholePlate: "removed", by: { kind: who.byAssistant ? "assistant" : "person", userId: who.userId, via: who.byAssistant ? who.via ?? "assistant" : screen }, pictures: who.pictures });
    }
  }
  return said;
}
