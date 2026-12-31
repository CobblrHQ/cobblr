// The last picture of each printer, kept where a restart does not lose it (#10297). The feed's own copy in memory
// stays the first word; this one is written every few minutes and once more when the print ends.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";

const SAVE_EVERY_MS = 5 * 60_000;
const MAX_BYTES = 4 * 1024 * 1024;
const savedAt = new Map<string, number>();
const refKey = (connId: string, deviceId: string) => `${connId}:${deviceId}`;

/** Keep this picture, unless one from the last few minutes is kept already. `last` keeps it whatever the pace: no newer one will come.
 *  Best effort: the picture's readers never wait on it. */
export async function saveLastPicture(db: Kysely<DigifabDB>, connId: string, deviceId: string, p: { picture: Buffer; takenAt: Date }, last = false): Promise<void> {
  if (!p.picture.length || p.picture.length > MAX_BYTES) return;
  const key = refKey(connId, deviceId);
  const before = savedAt.get(key);
  const since = before === undefined ? Infinity : Math.abs(p.takenAt.getTime() - before);
  if (last ? since === 0 : since < SAVE_EVERY_MS) return;
  savedAt.set(key, p.takenAt.getTime());
  try {
    await db
      .insertInto("digifab_camera_last_picture")
      .values({ connection_id: connId, device_id: deviceId, picture: p.picture, taken_at: p.takenAt })
      .onConflict((oc) => oc.columns(["connection_id", "device_id"]).doUpdateSet({ picture: p.picture, taken_at: p.takenAt }).where("digifab_camera_last_picture.taken_at", "<", p.takenAt))
      .execute();
  } catch (e) {
    if (before === undefined) savedAt.delete(key);
    else savedAt.set(key, before);
    console.warn("[digifab] a printer's last picture was not kept:", (e as Error).message);
  }
}

/** The kept picture, when it is newer than `after`. */
export async function readLastPicture(db: Kysely<DigifabDB>, connId: string, deviceId: string, after?: Date): Promise<{ picture: Buffer; takenAt: Date } | null> {
  let q = db.selectFrom("digifab_camera_last_picture").select(["picture", "taken_at"]).where("connection_id", "=", connId).where("device_id", "=", deviceId);
  if (after) q = q.where("taken_at", ">", after);
  const row = await q.executeTakeFirst();
  return row ? { picture: Buffer.from(row.picture), takenAt: new Date(row.taken_at) } : null;
}

/** Test only: as after a restart. */
export function forgetSavedTimes(): void {
  savedAt.clear();
}
