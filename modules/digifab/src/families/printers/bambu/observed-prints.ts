// A print Cobblr did not start (from the printer's screen, Bambu Studio): the pump saw it begin and end. It is recorded as an observed
// print AND goes through the same bed states as a print Cobblr started, so its bed needs clearing before the next print (bed-state.ts).
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { observedPrintStarted, recordPrintEnded } from "../../../bed-state.js";
import { autoClearWhereEnabled } from "../../../bed-clear-procedure.js";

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

/** What one printer report did to the observed prints: "started", "ended", or nothing. */
export async function recordObservedTransition(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, t: ObservedTransition): Promise<"started" | "ended" | null> {
  const { prev, newState, file } = t;
  if (newState === "printing" && t.prev !== "printing") {
    // Record the print IN PROGRESS now (ended_at null) so an externally-started
    // job shows in the list while it runs — deduped against an already-open row.
    const open = await db
      .selectFrom("digifab_observed_prints")
      .select("id")
      .where("connection_id", "=", connId)
      .where("serial", "=", serial)
      .where("status", "=", "printing")
      .where("ended_at", "is", null)
      .executeTakeFirst();
    let startedId: string | undefined = open?.id;
    if (!open) {
      startedId = (await db
        .insertInto("digifab_observed_prints")
        .values({ connection_id: connId, serial, file_ref: file, status: "printing", started_at: new Date(), ended_at: null })
        .returning("id")
        .executeTakeFirst()
        .catch((e) => { console.warn(`[digifab] observed-print start insert failed (${serial}):`, (e as Error).message); return undefined; }))?.id;
    }
    // A print Cobblr did not start goes through the same bed states as one it did (bed-state.ts).
    if (startedId) await observedPrintStarted(db, { connectionId: connId, deviceId: serial }, startedId).catch((e) => console.warn(`[digifab] bed state (${serial}):`, (e as Error).message));
    return "started";
  } else if ((newState === "completed" || newState === "failed") && (t.prev === "printing" || t.prev === "paused")) {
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
      endedId = (await db
        .insertInto("digifab_observed_prints")
        .values({ connection_id: connId, serial, file_ref: t.start?.file ?? file, status: newState, started_at: t.start?.at ?? null, ended_at: new Date() })
        .returning("id")
        .executeTakeFirst()
        .catch((e) => { console.warn(`[digifab] observed-print insert failed (${serial}):`, (e as Error).message); return undefined; }))?.id;
    }
    await noteObservedEnd(db, orgId, connId, serial, endedId, t.start?.at ?? null, newState === "completed" ? "finished" : "failed");
    return "ended";
  } else if (t.prev === undefined && (newState === "completed" || newState === "failed") && t.file) {
    // BACKFILL: we connected to a printer ALREADY sitting on a finished print —
    // it completed while the pump was down, or before observed-capture shipped.
    // Record it once, deduped by Bambu's print start time (or a 12h window when
    // it's absent) so a pump restart doesn't re-log the same print.
    const startedAt = t.gcodeStartedAt;
    let q = db.selectFrom("digifab_observed_prints").select("id").where("connection_id", "=", connId).where("serial", "=", serial);
    q = startedAt ? q.where("started_at", "=", startedAt) : q.where("ended_at", ">", new Date(Date.now() - 12 * 3_600_000));
    const dup = await q.executeTakeFirst();
    if (!dup) {
      const backfilled = await db
        .insertInto("digifab_observed_prints")
        .values({ connection_id: connId, serial, file_ref: file, status: newState, started_at: startedAt, ended_at: new Date() })
        .returning("id")
        .executeTakeFirst()
        .catch((e) => { console.warn(`[digifab] backfill insert failed (${serial}):`, (e as Error).message); return undefined; });
      await noteObservedEnd(db, orgId, connId, serial, backfilled?.id, startedAt, newState === "completed" ? "finished" : "failed");
    }
  }
  return null;
}

/** A print Cobblr did not start has ended: its bed needs clearing, the same as after a Cobblr job (bed-state.ts). Never throws. */
async function noteObservedEnd(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, observedId: string | undefined, startedAt: Date | null, how: "finished" | "failed"): Promise<void> {
  if (!observedId) return;
  const key = { connectionId: connId, deviceId: serial };
  try {
    const row = await db.selectFrom("digifab_observed_prints").select(["started_at", "created_at"]).where("id", "=", observedId).executeTakeFirst();
    await recordPrintEnded(db, key, { printRef: observedId, printKind: "observed", startedAt: startedAt ?? row?.started_at ?? row?.created_at ?? null, how });
    await autoClearWhereEnabled(db, key, async () => (await import("../../../jobs-core.js")).buildDriverById(db, orgId, connId));
  } catch (e) {
    console.warn(`[digifab] bed state (${serial}):`, (e as Error).message);
  }
}

