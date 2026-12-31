import { watchAsSeen } from "../../../watch-seen.js";
import { outsideFleetFields } from "../detectors/outside-watcher-read.js";
// What the floor says about every printer's camera and its watch: the farm card's "Camera: found / none /
// only through the bridge", "Watching (the edge model)", and the one-time question (#9891). The same
// fields reach the floor read, the API and the assistant, because they are the floor's own data.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { readFailureConfig } from "../failure-detect.js";
import { ownedDeviceRefs } from "../detectors/owned.js";
import { addressRequestsReady, printerInContact } from "./address-wait.js";
import { ADDRESS_NEEDED_NOTE, cameraLabel, cameraNeedsSetup, readCameraFindings } from "./find-camera.js";
import { askFor, printersNeedingAccess } from "./camera-access-ask.js";
import { pictureStatus } from "./picture-status.js";
import { detectorSaid, printerWatchSwitches, watchState } from "./camera-watch.js";

export const CAMERA_WATCH_QUESTION = "Watch every printer's camera for failures";

export async function cameraFleetFields(db: Kysely<DigifabDB>): Promise<(connectionId: string, deviceId: string) => Record<string, unknown>> {
  const [cfg, findings, switches, owned, watchRows, feeds] = await Promise.all([
    readFailureConfig(db),
    readCameraFindings(db),
    printerWatchSwitches(db),
    ownedDeviceRefs(db),
    db.selectFrom("digifab_failure_watch").select(["connection_id", "device_id", "last_source"]).execute(),
    db.selectFrom("digifab_camera_feed").select(["connection_id", "device_id", "watch_until", "last_picture_at"]).execute(),
  ]);
  const detector = cfg.detector_id ? await db.selectFrom("digifab_detectors").select("label").where("id", "=", cfg.detector_id).executeTakeFirst() : null;
  const cameraSince = new Map((await db.selectFrom("digifab_printer_cameras").select(["connection_id", "device_id", "created_at"]).execute()).map((r) => [`${r.connection_id}:${r.device_id}`, r.created_at]));
  const lastSource = new Map(watchRows.map((r) => [`${r.connection_id}:${r.device_id}`, r.last_source]));
  const feedOf = new Map(feeds.map((r) => [`${r.connection_id}:${r.device_id}`, r]));
  const ready = await addressRequestsReady(db);
  const outside = await outsideFleetFields(db);
  const now = Date.now();
  return (connectionId, deviceId) => {
    const key = `${connectionId}:${deviceId}`;
    const finding = findings.get(key) ?? null;
    const watch = watchState({ cfg, printerSwitch: switches.get(key) ?? null, camera: finding, ownedByDetector: owned.has(key), outside: outside(connectionId, deviceId) });
    const feed = feedOf.get(key);
    return {
      outside_watchers: outside(connectionId, deviceId),
      camera_finding: {
        state: finding?.state ?? "unknown",
        via_bridge: finding?.via_bridge ?? false,
        source: finding?.source ?? null,
        // There is a camera, and Cobblr lacks what it takes to reach it.
        needs_setup: cameraNeedsSetup(finding),
        note: finding?.note === ADDRESS_NEEDED_NOTE && !ready.has(key) ? (printerInContact(connectionId, deviceId, now) ? "Waiting for the printer to report its address. Its camera is found automatically." : "Switched off. Its camera is found when it is next on.") : finding?.note ?? "",
        label: cameraLabel(finding),
        checked_at: finding?.checked_at ?? null,
      },
      camera_watch: {
        ...watch,
        detector: detectorSaid(cfg.backend, detector?.label ?? null, lastSource.get(key) ?? null),
        taking_pictures: !!feed?.watch_until && new Date(feed.watch_until).getTime() > now,
        last_picture_at: feed?.last_picture_at ?? null,
        // Never silent: a watched printer says when its last picture was taken, or since when it has had none and why.
        ...(watch.watching ? { picture: pictureStatus({ lastPictureAt: feed?.last_picture_at ?? null, knownSince: cameraSince.get(key) ?? new Date(now), camera: finding ? { state: finding.state, note: finding.note } : null, feedSeen: !!feed }) } : {}),
      },
    };
  };
}

/** The workspace's standing: what a printer with no choice gets, and whether it has been asked. */
export async function cameraFloorFields(db: Kysely<DigifabDB>): Promise<Record<string, unknown>> {
  const cfg = await readFailureConfig(db);
  const waiting = await printersNeedingAccess(db);
  const cameraOf = await cameraFleetFields(db);
  const links = await db.selectFrom("digifab_device_links").select(["machine_id", "connection_id", "remote_device_id"]).execute();
  const beds = await db.selectFrom("digifab_bed_state").select(["connection_id", "remote_device_id", "state", "state_since"]).execute();
  return {
    printers: links.map(link => {
      const bed = beds.find(b => b.connection_id === link.connection_id && b.remote_device_id === link.remote_device_id);
      return { machine_id: link.machine_id, connection_id: link.connection_id, device_id: link.remote_device_id,
        ...watchAsSeen(cameraOf(link.connection_id, link.remote_device_id), { klass: bed?.state === "printing" ? "printing" : "idle", outOfContact: false, printStartedAt: bed?.state === "printing" ? bed.state_since : null }) };
    }),
    camera_watch: {
      default: cfg.camera_watch_default,
      detection_on: cfg.enabled,
      prompt: { pending: cfg.camera_watch_default === null, question: CAMERA_WATCH_QUESTION },
      // Every printer whose camera waits for its access code, in one request. Names and ids only: a code is typed in the form, by a person.
      access_needed: waiting.length ? { sentence: askFor(waiting), printers: waiting.map(({ connection_id, device_id, name, lacks }) => ({ connection_id, device_id, name, lacks })) } : null,
    },
  };
}
