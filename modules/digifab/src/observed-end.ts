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

