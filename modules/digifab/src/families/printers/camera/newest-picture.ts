// The newest picture there is of a printer, always with when it was taken, or the one reason there is none (#10297).
// An app's wall screen asks for it. A picture the watch took a moment ago is that picture, so a screen never takes a
// Bambu's one-client camera from the feed; otherwise the camera is asked by the route it was found through (a printer
// on a linked account has no LAN access typed for it, and has a camera all the same); and when it does not answer,
// the last picture that was taken, however old.
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { PrinterPictureReason } from "@cobblr/platform-contract/printer-picture";
import type { DigifabDB } from "../../../db.js";
import { classify } from "../../../state.js";
import { ownedDeviceRefs } from "../detectors/owned.js";
import { lastKeptPicture } from "./camera-feed.js";
import { cameraNeedsSetup } from "./find-camera.js";
import { readLastPicture, saveLastPicture } from "./last-picture.js";
import { takeCameraBytesOrWhy } from "./take-picture.js";

type Kept = { picture: Buffer; takenAt: Date };
export type NewestPicture = (Kept & { live: boolean }) | { picture: null; reason: PrinterPictureReason };

/** A picture this recent is the picture: every screen asking at once shares it. */
const RECENT_MS = 30_000;
/** A camera that did not answer is not asked again this soon: the caller would wait for the same nothing. */
const SILENT_MS = 30_000;
/** A Bambu's own report older than this is a printer out of contact (bambu-status-store keeps the same window). */
const CONTACT_MS = 90_000;

const taken = new Map<string, Kept>();
const silentAt = new Map<string, number>();
const refKey = (connId: string, deviceId: string) => `${connId}:${deviceId}`;

/** Test only: as after a restart. */
export function forgetNewestPictures(): void {
  taken.clear();
  silentAt.clear();
}

/** The watch's own last picture, with what the printer was doing then when that is still held; after a restart, the one
 *  that was kept. What a program and an assistant are handed: neither makes the camera take one. */
export async function lastWatchPicture(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<ReturnType<typeof lastKeptPicture>> {
  const held = lastKeptPicture(connId, deviceId);
  if (held?.jpeg.length) return held;
  const saved = await readLastPicture(db, connId, deviceId);
  return saved ? { jpeg: saved.picture, at: saved.takenAt } : null;
}

/** The newest picture held, however old: the feed's, one a screen's ask took, or the one a restart did not lose. */
export async function newestKept(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<Kept | null> {
  const feed = lastKeptPicture(connId, deviceId);
  const asked = taken.get(refKey(connId, deviceId)) ?? null;
  const fromFeed: Kept | null = feed?.jpeg.length ? { picture: feed.jpeg, takenAt: feed.at } : null;
  const held = fromFeed && asked ? (fromFeed.takenAt >= asked.takenAt ? fromFeed : asked) : (fromFeed ?? asked);
  if (held && Date.now() - held.takenAt.getTime() <= RECENT_MS) return held;
  return (await readLastPicture(db, connId, deviceId, held?.takenAt)) ?? held;
}

/** Whether the printer is off or silent, from what is already known of it: no driver, no camera. */
async function outOfContact(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<boolean> {
  const own = await db.selectFrom("digifab_bambu_status").select(["state", "updated_at"]).where("connection_id", "=", connId).where("serial", "=", deviceId).executeTakeFirst();
  if (own) return Date.now() - new Date(own.updated_at).getTime() > CONTACT_MS || classify(own.state ?? "") === "offline";
  const list = await db.selectFrom("digifab_fleet_device_cache").select("devices").where("connection_id", "=", connId).executeTakeFirst();
  const devices = !list ? [] : ((typeof list.devices === "string" ? JSON.parse(list.devices) : list.devices) as Array<{ id: string; state?: string | null }>);
  const state = devices.find((d) => d.id === deviceId)?.state;
  return !!state && classify(state) === "offline";
}

/** A frame the bridge's agent pushed, for a printer whose pictures come that way. */
async function relayed(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<Kept | null> {
  const setting = await db.selectFrom("digifab_device_settings").select("snapshot_relay").where("connection_id", "=", connId).where("remote_device_id", "=", deviceId).executeTakeFirst();
  if (!setting?.snapshot_relay) return null;
  const row = await db.selectFrom("digifab_device_snapshots").select(["jpeg", "updated_at"]).where("connection_id", "=", connId).where("remote_device_id", "=", deviceId).executeTakeFirst();
  return row ? { picture: Buffer.from(row.jpeg), takenAt: new Date(row.updated_at) } : null;
}

export async function newestPicture(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<NewestPicture> {
  // The kept pictures are one memory for the whole server: the connection has to be this workspace's.
  if (!(await platform().devices.connections().get(orgId, connId))) return { picture: null, reason: "no_printer" };
  const key = refKey(connId, deviceId);
  const [own, pushed] = await Promise.all([newestKept(db, connId, deviceId), relayed(db, connId, deviceId)]);
  const kept = own && pushed ? (own.takenAt >= pushed.takenAt ? own : pushed) : (own ?? pushed);
  if (kept && Date.now() - kept.takenAt.getTime() <= RECENT_MS) return { ...kept, live: false };

  // One system reads a camera: a detector that owns it is not raced for it.
  if ((await ownedDeviceRefs(db)).has(key)) return kept ? { ...kept, live: false } : { picture: null, reason: "detector" };
  const away = await outOfContact(db, connId, deviceId);
  if (kept && (away || Date.now() - (silentAt.get(key) ?? -Infinity) < SILENT_MS)) return { ...kept, live: false };

  const got = await takeCameraBytesOrWhy(db, orgId, connId, deviceId);
  if (got.bytes) {
    silentAt.delete(key);
    const now: Kept = { picture: got.bytes, takenAt: new Date() };
    taken.set(key, now);
    await saveLastPicture(db, connId, deviceId, now);
    return { ...now, live: true };
  }
  silentAt.set(key, Date.now());
  // The print's own look may have taken one while this ask waited.
  const since = (await newestKept(db, connId, deviceId)) ?? kept;
  if (since) return { ...since, live: false };
  if (away) return { picture: null, reason: "printer_off" };
  if (!got.none) return { picture: null, reason: "camera_off" };
  const cam = await db.selectFrom("digifab_printer_cameras").select(["state", "note"]).where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst();
  return { picture: null, reason: cam && cameraNeedsSetup({ state: cam.state as "found" | "none" | "unknown", note: cam.note ?? "" }) ? "needs_setup" : "no_camera" };
}
