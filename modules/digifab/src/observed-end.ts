// The end of a print Cobblr did not start, whoever saw it: a family's own feed (Bambu's) or the watcher of every brand
// (outside-watch.ts). One function, so both leave the bed the same way.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";
import { recordPrintEnded } from "./bed-state.js";
import { autoClearWhereEnabled } from "./bed-clear-procedure.js";

/** A print Cobblr did not start has ended: its bed needs clearing, the same as after a Cobblr job (bed-state.ts). Never throws. */
export async function noteObservedEnd(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, observedId: string | undefined, startedAt: Date | null, how: "finished" | "failed", opts: { autoClear?: boolean } = {}): Promise<void> {
  if (!observedId) return;
  const key = { connectionId: connId, deviceId: serial };
  try {
    const row = await db.selectFrom("digifab_observed_prints").select(["started_at", "created_at"]).where("id", "=", observedId).executeTakeFirst();
    await recordPrintEnded(db, key, { printRef: observedId, printKind: "observed", startedAt: startedAt ?? row?.started_at ?? row?.created_at ?? null, how });
    if (opts.autoClear !== false) await autoClearWhereEnabled(db, key, async () => (await import("./jobs-core.js")).buildDriverById(db, orgId, connId));
  } catch (e) {
    console.warn(`[digifab] bed state (${serial}):`, (e as Error).message);
  }
}


/** A printer began a print while an older one of its own was still open: the older one ended, however the printer last read.
 *  Closes every open observed print of this printer and returns whether any was open. The caller records the new print and
 *  moves the bed to it, so the bed, the history and the filament draw follow the right print. */
export async function closeOpenObservedPrints(db: Kysely<DigifabDB>, connId: string, serial: string, how: "finished" | "failed", at: Date): Promise<number> {
  const open = await db.selectFrom("digifab_observed_prints").select("id").where("connection_id", "=", connId).where("serial", "=", serial).where("status", "=", "printing").where("ended_at", "is", null).execute();
  for (const o of open) await db.updateTable("digifab_observed_prints").set({ status: how === "failed" ? "failed" : "completed", ended_at: at }).where("id", "=", o.id).where("ended_at", "is", null).execute();
  return open.length;
}
