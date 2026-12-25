// The one open print a printer can have among those Cobblr did not start. The database holds the rule (a partial unique index),
// so two readers that see the same start (the printer's own feed and the watcher of every brand) record one print, not two.
import type { Kysely } from "kysely";
import type { DigifabDB } from "./db.js";

const UNIQUE_VIOLATION = "23505";

/** This printer's open print: the one already on record, or a new one. `opened` says whether this call recorded it. */
export async function openObservedPrint(db: Kysely<DigifabDB>, key: { connectionId: string; deviceId: string }, file: string | null, at: Date): Promise<{ id: string; opened: boolean }> {
  const find = () => db.selectFrom("digifab_observed_prints").select("id").where("connection_id", "=", key.connectionId).where("serial", "=", key.deviceId).where("status", "=", "printing").where("ended_at", "is", null).executeTakeFirst();
  const open = await find();
  if (open) return { id: open.id, opened: false };
  try {
    const row = await db.insertInto("digifab_observed_prints").values({ connection_id: key.connectionId, serial: key.deviceId, file_ref: file, status: "printing", started_at: at, ended_at: null }).returning("id").executeTakeFirstOrThrow();
    return { id: row.id, opened: true };
  } catch (e) {
    if ((e as { code?: string }).code !== UNIQUE_VIOLATION) throw e;
    const theirs = await find();
    if (!theirs) throw e;
    return { id: theirs.id, opened: false };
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
