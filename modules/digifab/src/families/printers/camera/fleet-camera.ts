// What the floor says about every printer's camera and its watch: the farm card's "Camera: found / none /
// only through the bridge", "Watching (the edge model)", and the one-time question (#9891). The same
// fields reach the floor read, the API and the assistant, because they are the floor's own data.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { readFailureConfig } from "../failure-detect.js";
import { ownedDeviceRefs } from "../detectors/owned.js";
import { cameraLabel, readCameraFindings } from "./find-camera.js";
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
  const lastSource = new Map(watchRows.map((r) => [`${r.connection_id}:${r.device_id}`, r.last_source]));
  const feedOf = new Map(feeds.map((r) => [`${r.connection_id}:${r.device_id}`, r]));
  const now = Date.now();
  return (connectionId, deviceId) => {
    const key = `${connectionId}:${deviceId}`;
    const finding = findings.get(key) ?? null;
    const watch = watchState({ cfg, printerSwitch: switches.get(key) ?? null, camera: finding, ownedByDetector: owned.has(key) });
    const feed = feedOf.get(key);
    return {
      camera_finding: {
        state: finding?.state ?? "unknown",
        via_bridge: finding?.via_bridge ?? false,
        source: finding?.source ?? null,
        note: finding?.note ?? "",
        label: cameraLabel(finding),
        checked_at: finding?.checked_at ?? null,
      },
      camera_watch: {
        ...watch,
        detector: detectorSaid(cfg.backend, detector?.label ?? null, lastSource.get(key) ?? null),
        taking_pictures: !!feed?.watch_until && new Date(feed.watch_until).getTime() > now,
        last_picture_at: feed?.last_picture_at ?? null,
      },
    };
  };
}

/** The workspace's standing: what a printer with no choice gets, and whether it has been asked. */
export async function cameraFloorFields(db: Kysely<DigifabDB>): Promise<Record<string, unknown>> {
  const cfg = await readFailureConfig(db);
  return {
    camera_watch: {
      default: cfg.camera_watch_default,
      detection_on: cfg.enabled,
      prompt: { pending: cfg.camera_watch_default === null, question: CAMERA_WATCH_QUESTION },
    },
  };
}
