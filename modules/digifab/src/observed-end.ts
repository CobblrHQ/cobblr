// The end of a print Cobblr did not start, whoever saw it: a family's own feed (Bambu's) or the watcher of every brand
// (outside-watch.ts). One function, so both leave the bed the same way.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { observedPrintStarted, recordPrintEnded, type BedKey, type EndedHow } from "./bed-state.js";
import { autoClearWhereEnabled } from "./bed-clear-procedure.js";
import { openObservedPrint } from "./observed-open.js";

/** A print Cobblr did not start has ended: its bed needs clearing, the same as after a Cobblr job (bed-state.ts). Never throws. */
export async function noteObservedEnd(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, observedId: string | undefined, startedAt: Date | null, how: EndedHow, opts: { autoClear?: boolean } = {}): Promise<void> {
  if (!observedId) return;
  const key = { connectionId: connId, deviceId: serial };
  try {
    const row = await db.selectFrom("digifab_observed_prints").select(["started_at", "created_at", "ended_at"]).where("id", "=", observedId).executeTakeFirst();
    await recordPrintEnded(db, key, { printRef: observedId, printKind: "observed", startedAt: startedAt ?? row?.started_at ?? row?.created_at ?? null, how, endedAt: row?.ended_at ?? null });
    if (opts.autoClear !== false) await autoClearWhereEnabled(db, key, async () => (await import("./jobs-core.js")).buildDriverById(db, orgId, connId));
  } catch (e) {
    console.warn(`[digifab] bed state (${serial}):`, (e as Error).message);
  }
}

/** The printer is printing `file`, which Cobblr did not send, where a Cobblr job was: record that print and give it the bed, so the
 *  bed needs clearing when it ends (outside-watch.ts) and never reads Clear under it. One open record per printer. */
export async function followOtherPrint(db: Kysely<DigifabDB>, key: BedKey, file: string, now = new Date()): Promise<void> {
  const { id } = await openObservedPrint(db, key, file, now);
  await observedPrintStarted(db, key, id, { supersede: true });
}
