// Is the bed of a printer known to be clear? A person's bed-clear verdict on a
// job (digifab_jobs.outcome_source = 'bed-clear') counts when it is newer than
// every print the printer has ended since (observed prints) and than every job
// made for it. Anything else leaves the question to the person starting.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";

/** PURE. The verdict clears the bed only if nothing printed or was queued after it. */
export function verdictClearsBed(verdictAt: Date | null, lastPrintEndedAt: Date | null, lastJobMadeAt: Date | null): boolean {
  if (!verdictAt) return false;
  if (lastPrintEndedAt && lastPrintEndedAt.getTime() >= verdictAt.getTime()) return false;
  if (lastJobMadeAt && lastJobMadeAt.getTime() > verdictAt.getTime()) return false;
  return true;
}

export async function bedClearRecorded(db: Kysely<DigifabDB>, connectionId: string, serial: string): Promise<boolean> {
  const verdict = await db.selectFrom("digifab_jobs").select(["outcome_at"])
    .where("connection_id", "=", connectionId).where("target_device", "=", serial)
    .where("outcome_source", "=", "bed-clear").where("outcome_at", "is not", null)
    .orderBy("outcome_at", "desc").limit(1).executeTakeFirst();
  if (!verdict?.outcome_at) return false;
  const ended = await db.selectFrom("digifab_observed_prints").select(["ended_at"])
    .where("connection_id", "=", connectionId).where("serial", "=", serial).where("ended_at", "is not", null)
    .orderBy("ended_at", "desc").limit(1).executeTakeFirst();
  const made = await db.selectFrom("digifab_jobs").select(["created_at"])
    .where("connection_id", "=", connectionId).where("target_device", "=", serial)
    .orderBy("created_at", "desc").limit(1).executeTakeFirst();
  return verdictClearsBed(new Date(verdict.outcome_at), ended?.ended_at ? new Date(ended.ended_at) : null, made?.created_at ? new Date(made.created_at) : null);
}
