import { outsideFleetFields } from "../detectors/outside-watcher-read.js";
// A print that starts with nobody watching it says so (#10032): the start's answer, in the app and from the
// assistant, and the notice that a print started, carry the one sentence "Nobody is watching this print: why".
//
// The verdict is `watchState`'s, the same one the card and the watch itself use, so a start never says
// "watched" for a printer the watch would skip, and never "unwatched" for one it would look at. A start
// says only the unwatched side: a printer that is watched says nothing new, and a machine that is not a
// printer (a laser, a CNC) is not asked.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { ownedDeviceRefs } from "../detectors/owned.js";
import { readFailureConfig } from "../failure-detect.js";
import { printerWatchSwitches, watchState, type WatchState } from "./camera-watch.js";

/** The reason a person can act on, without the card's "Not watching:" lead. */
export function whyNobodyWatches(state: Pick<WatchState, "label">): string {
  return state.label.replace(/^Not watching:\s*/i, "").trim();
}

/** PURE. The sentence for a print nobody watches, or null when the watch looks at it. `cameraNote` is what the
 *  camera finding says to do about a missing camera. */
export function unwatchedSentence(state: WatchState, cameraNote?: string | null): string | null {
  if (state.watching) return null;
  const why = whyNobodyWatches(state);
  const act = state.why === "no-camera" && cameraNote ? ` ${cameraNote}` : "";
  return `Nobody is watching this print: ${why}.${act}`;
}

/** The sentence for one printer about to print, or null when it is watched. */
export async function unwatchedNoteFor(db: Kysely<DigifabDB>, connId: string, deviceId: string, opts: { knownPrinterOnly?: boolean } = {}): Promise<string | null> {
  const [cfg, switches, owned, camera] = await Promise.all([
    readFailureConfig(db),
    printerWatchSwitches(db),
    ownedDeviceRefs(db),
    db.selectFrom("digifab_printer_cameras").select(["state", "note"]).where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst(),
  ]);
  // A job can go to a laser or a CNC, which have no camera feed: only a machine the camera sweep has met as a printer is asked.
  if (opts.knownPrinterOnly && !camera) return null;
  const outsiders = (await outsideFleetFields(db))(connId, deviceId);
  let state = watchState({
    cfg,
    printerSwitch: switches.get(`${connId}:${deviceId}`) ?? null,
    camera: camera ? { state: camera.state as "found" | "none" | "unknown" } : null,
    ownedByDetector: owned.has(`${connId}:${deviceId}`),
    outside: outsiders,
  });
  if (outsiders.length) {
    const feed = await db.selectFrom("digifab_camera_feed").select("last_picture_at").where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst();
    const bed = await db.selectFrom("digifab_bed_state").select("state_since").where("connection_id", "=", connId).where("remote_device_id", "=", deviceId).executeTakeFirst();
    const taken = feed?.last_picture_at ? new Date(feed.last_picture_at).getTime() : 0;
    const ownSeeing = state.why === "owned-by-detector" || (state.watching && state.why !== "outside-watcher" && taken <= Date.now() && Date.now() - taken < 11 * 60_000 && !!bed && taken >= new Date(bed.state_since).getTime());
    if (!ownSeeing && !outsiders.some(w => w.watching)) state = { ...state, watching: false, why: "outside-quiet", label: `Not watching: ${outsiders[0]!.why}` };
  }
  return unwatchedSentence(state, camera?.note ?? null);
}
