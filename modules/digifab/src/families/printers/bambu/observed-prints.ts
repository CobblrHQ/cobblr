// A print Cobblr did not start (from the printer's screen, Bambu Studio): the pump saw it begin and end. It is recorded as an observed
// print AND goes through the same bed states as a print Cobblr started, so its bed needs clearing before the next print (bed-state.ts).
import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { observedPrintStarted, type EndedHow } from "../../../bed-state.js";
import { noteObservedEnd } from "../../../observed-end.js";
import { closeOpenObservedPrints, openObservedPrint } from "../../../observed-open.js";

export interface ObservedTransition {
  /** The state this printer was last seen in (undefined: first report since the process started). */
  prev: string | undefined;
  newState: string;
  file: string | null;
  /** The start this process saw, when it did. */
  start: { file: string | null; at: Date } | undefined;
  /** The print's start time as the printer reports it, for backfill. */
  gcodeStartedAt: Date | null;
}

const ENDS: readonly string[] = ["completed", "failed", "cancelled"];
const howOf = (state: string): EndedHow => (state === "completed" ? "finished" : state === "cancelled" ? "cancelled" : "failed");

/** A finished print has no unique key: two reports of one end, handled at once, would each find no row and each write one. So the
 *  look and the write happen under one lock per printer. */
const oncePerPrinter = <T>(db: Kysely<DigifabDB>, connId: string, serial: string, work: (trx: Kysely<DigifabDB>) => Promise<T>): Promise<T> =>
  db.transaction().execute(async (trx) => {
    await sql`select pg_advisory_xact_lock(hashtext(${`digifab-observed:${connId}:${serial}`}))`.execute(trx);
    return work(trx);
  });

/** The start of the finished print each printer was last judged on, so a printer that sits on it for days is asked about once. */
const judged = new Map<string, number>();
export const forgetJudgedFinishes = (): void => judged.clear();

/** Is the finished print this printer shows one nobody recorded: it began after the last end on record here, and no print of
 *  Cobblr's is still open on it? Without a start time only a printer never seen before can be told. */
async function finishedUnseen(db: Kysely<DigifabDB>, connId: string, serial: string, t: ObservedTransition, now: Date): Promise<boolean> {
  if (!t.gcodeStartedAt) return t.prev === undefined;
  const began = t.gcodeStartedAt.getTime();
  const key = `${connId}:${serial}`;
  // A start that is still to come is a printer with a wrong clock: nothing can be read from it.
  if (began > now.getTime() || judged.get(key) === began) return false;
  const jobs = await db.selectFrom("digifab_jobs").select(["status", "updated_at"]).where("connection_id", "=", connId).where("target_device", "=", serial).orderBy("updated_at", "desc").limit(50).execute();
  const { occupiesDevice } = await import("../../../jobs-core.js");
  if (jobs.some((j) => occupiesDevice(j.status))) return false;
  const last = await db.selectFrom("digifab_observed_prints").select("ended_at").where("connection_id", "=", connId).where("serial", "=", serial).where("ended_at", "is not", null).orderBy("ended_at", "desc").limit(1).executeTakeFirst();
  const ends = [last?.ended_at, jobs[0]?.updated_at].flatMap((d) => (d ? [new Date(d).getTime()] : []));
  judged.set(key, began);
  return ends.every((end) => began > end);
}

/** What one printer report did to the observed prints: "started", "ended", or nothing. */
export async function recordObservedTransition(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, t: ObservedTransition): Promise<"started" | "ended" | null> {
  const { prev, newState, file } = t;
  if (newState === "printing" && t.prev !== "printing") {
    // A printer that was idle, finished or failed and now prints is a NEW print: an older one still open
    // was never closed, and the new one must not be folded into it. A resume from pause, and a first
    // report after a restart (no previous state), are the same print and stay deduped below.
    const newPrint = t.prev !== undefined && t.prev !== "printing" && t.prev !== "paused";
    const replaced = newPrint ? await closeOpenObservedPrints(db, connId, serial, t.prev === "failed" ? "failed" : "finished", new Date()).catch(() => 0) : 0;
    // Record the print IN PROGRESS now (ended_at null) so an externally-started
    // job shows in the list while it runs — deduped against an already-open row.
    const startedId = await openObservedPrint(db, { connectionId: connId, deviceId: serial }, file, new Date())
      .then((p) => p.id, (e) => { console.warn(`[digifab] observed-print start insert failed (${serial}):`, (e as Error).message); return undefined; });
    // A print Cobblr did not start goes through the same bed states as one it did (bed-state.ts).
    if (startedId) await observedPrintStarted(db, { connectionId: connId, deviceId: serial }, startedId, { supersede: replaced > 0 }).catch((e) => console.warn(`[digifab] bed state (${serial}):`, (e as Error).message));
    return "started";
  } else if (ENDS.includes(newState) && (t.prev === "printing" || t.prev === "paused")) {
    // Close the open in-progress row if one exists; else insert a terminal row.
    const open = await db
      .selectFrom("digifab_observed_prints")
      .select("id")
      .where("connection_id", "=", connId)
      .where("serial", "=", serial)
      .where("status", "=", "printing")
      .where("ended_at", "is", null)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
    let endedId: string | undefined = open?.id;
    if (open) {
      await db
        .updateTable("digifab_observed_prints")
        .set({ status: newState, ended_at: new Date(), ...((t.start?.file ?? file) ? { file_ref: t.start?.file ?? file } : {}) })
        .where("id", "=", open.id)
        .execute()
        .catch((e) => console.warn(`[digifab] observed-print close failed (${serial}):`, (e as Error).message));
    } else {
      // The outside-print watcher (outside-watch.ts) may have closed this print a moment ago from the printer's own reading.
      const added = await oncePerPrinter(db, connId, serial, async (trx) => {
        // check-then-insert: under this printer's advisory lock (oncePerPrinter).
        const justEnded = await trx.selectFrom("digifab_observed_prints").select("id").where("connection_id", "=", connId).where("serial", "=", serial).where("ended_at", ">", new Date(Date.now() - 5 * 60_000)).executeTakeFirst();
        if (justEnded) return null;
        // check-then-insert: under this printer's advisory lock (oncePerPrinter).
        return trx
          .insertInto("digifab_observed_prints")
          .values({ connection_id: connId, serial, file_ref: t.start?.file ?? file, status: newState, started_at: t.start?.at ?? null, ended_at: new Date() })
          .returning("id")
          .executeTakeFirstOrThrow();
      }).catch((e) => { console.warn(`[digifab] observed-print insert failed (${serial}):`, (e as Error).message); return undefined; });
      if (added === null) return null;
      endedId = added?.id;
    }
    await noteObservedEnd(db, orgId, connId, serial, endedId, t.start?.at ?? null, howOf(newState));
    return "ended";
  } else if (ENDS.includes(newState) && t.file && (await finishedUnseen(db, connId, serial, t, new Date()))) {
    // The printer sits on a finished print nobody saw run: it was started and ended while Cobblr was away or the line to the
    // printer was down. What the printer was last seen in does not matter (it was often sitting on an older finished print), only
    // that this print began after the last one on record. Recorded once, by its start time, or within 12 h when it gives none.
    const startedAt = t.gcodeStartedAt;
    const backfilled = await oncePerPrinter(db, connId, serial, async (trx) => {
      let q = trx.selectFrom("digifab_observed_prints").select("id").where("connection_id", "=", connId).where("serial", "=", serial);
      q = startedAt ? q.where("started_at", "=", startedAt) : q.where("ended_at", ">", new Date(Date.now() - 12 * 3_600_000));
      if (await q.executeTakeFirst()) return null;
      // check-then-insert: under this printer's advisory lock (oncePerPrinter).
      return trx
        .insertInto("digifab_observed_prints")
        .values({ connection_id: connId, serial, file_ref: file, status: newState, started_at: startedAt, ended_at: new Date() })
        .returning("id")
        .executeTakeFirstOrThrow();
    }).catch((e) => { console.warn(`[digifab] backfill insert failed (${serial}):`, (e as Error).message); return undefined; });
    if (backfilled !== null) await noteObservedEnd(db, orgId, connId, serial, backfilled?.id, startedAt, howOf(newState), { autoClear: false });
  }
  return null;
}
