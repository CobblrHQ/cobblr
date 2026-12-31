// Who is watched for failures: a workspace setting for what a printer gets, a printer's own switch over it,
// and the one-time question for a workspace that never chose (#9891).
//
//   the printer's switch (true / false)  beats  the workspace's choice  beats  what the workspace already had
//   (a workspace that had failure detection on before this existed keeps watching every printer: an update
//   never turns a feature off either). A workspace that never chose, with detection off, is ASKED, and
//   nothing is switched on for it.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import type { FailureConfig } from "../failure-detect.js";
import type { StoredCamera } from "./find-camera.js";

export type WatchWhy = "outside-watcher" | "outside-quiet" | "watching" | "printer-off" | "workspace-off" | "not-chosen" | "detection-off" | "no-camera" | "owned-by-detector";

export interface WatchState {
  /** Pictures of this printer are scored for a failure while it prints. */
  watching: boolean;
  why: WatchWhy;
  /** The printer's own switch: null follows the workspace. */
  printer_switch: boolean | null;
  /** The sentence the card shows. */
  label: string;
}

const WORDS: Record<WatchWhy, string> = {
  "outside-watcher": "Watched by the outside watcher",
  "outside-quiet": "Not watching: the outside watcher is quiet",
  watching: "Watching for failures",
  "printer-off": "Not watching: switched off for this printer",
  "workspace-off": "Not watching: the workspace chose not to watch printers",
  "not-chosen": "Not watching: the workspace has not chosen yet",
  "detection-off": "Not watching: failure detection is off",
  "no-camera": "Not watching: no camera",
  "owned-by-detector": "Watched by its own detector",
};

/** PURE. Is this printer watched, and if not, the reason a person can act on. */
function ownWatchState(input: { cfg: Pick<FailureConfig, "enabled" | "camera_watch_default">; printerSwitch: boolean | null; camera: Pick<StoredCamera, "state"> | null; ownedByDetector: boolean; outside?: { watching: boolean; why: string }[] }): WatchState {
  const { cfg, printerSwitch, camera, ownedByDetector } = input;
  const state = (why: WatchWhy): WatchState => ({ watching: why === "watching" || why === "owned-by-detector", why, printer_switch: printerSwitch, label: WORDS[why] });
  if (ownedByDetector) return state("owned-by-detector");
  if (printerSwitch === false) return state("printer-off");
  if (camera?.state === "none") return state("no-camera");
  if (printerSwitch === true) return cfg.enabled ? state("watching") : state("detection-off");
  if (cfg.camera_watch_default === false) return state("workspace-off");
  if (cfg.camera_watch_default === null && !cfg.enabled) return state("not-chosen");
  return cfg.enabled ? state("watching") : state("detection-off");
}

/** The printers' own switches, one query, keyed "connection:device". */
export async function printerWatchSwitches(db: Kysely<DigifabDB>): Promise<Map<string, boolean>> {
  const rows = await db.selectFrom("digifab_device_settings").select(["connection_id", "remote_device_id", "camera_watch"]).where("camera_watch", "is not", null).execute();
  return new Map(rows.map((r) => [`${r.connection_id}:${r.remote_device_id}`, r.camera_watch as boolean]));
}

/** One printer's own switch: true, false, or null to follow the workspace again. */
export async function setPrinterCameraWatch(db: Kysely<DigifabDB>, connId: string, deviceId: string, value: boolean | null): Promise<void> {
  await db
    .insertInto("digifab_device_settings")
    .values({ connection_id: connId, remote_device_id: deviceId, camera_watch: value })
    .onConflict((oc) => oc.columns(["connection_id", "remote_device_id"]).doUpdateSet({ camera_watch: value, updated_at: new Date() }))
    .execute();
}

/** The workspace's answer: watch every printer's camera for failures (yes), or do not (no). Yes also turns
 *  failure detection on, since that is what the answer asks for. Returns what it was. */
export async function answerCameraWatch(db: Kysely<DigifabDB>, yes: boolean): Promise<{ was: boolean | null; wasEnabled: boolean }> {
  const row = await db.selectFrom("digifab_failure_config").select(["camera_watch_default", "enabled"]).where("id", "=", true).executeTakeFirst();
  const patch = { camera_watch_default: yes, ...(yes ? { enabled: true } : {}), updated_at: new Date() };
  await db
    .insertInto("digifab_failure_config")
    .values({ id: true, ...patch })
    .onConflict((oc) => oc.column("id").doUpdateSet(patch))
    .execute();
  return { was: row?.camera_watch_default ?? null, wasEnabled: !!row?.enabled };
}

export interface DetectorSaid { kind: "edge" | "llm" | "detector" | "auto"; label: string }

/** PURE. Which detector is watching, as the card says it. `lastSource` is what actually read last. */
export function detectorSaid(backend: FailureConfig["backend"], detectorLabel: string | null, lastSource: string | null): DetectorSaid {
  const known = (s: string | null): DetectorSaid | null => (s === "edge" ? { kind: "edge", label: "the edge model" } : s === "llm" ? { kind: "llm", label: "vision AI" } : s === "detector" ? { kind: "detector", label: detectorLabel ?? "an outside detector" } : null);
  if (backend === "edge") return { kind: "edge", label: "the edge model" };
  if (backend === "llm") return { kind: "llm", label: "vision AI" };
  if (backend === "detector") return { kind: "detector", label: detectorLabel ?? "an outside detector" };
  return known(lastSource) ?? { kind: "auto", label: "the edge model, vision AI if the bridge has none" };
}

export function watchState(input: Parameters<typeof ownWatchState>[0]): WatchState {
  const own = ownWatchState(input);
  if (own.watching || !input.outside?.length) return own;
  if (input.outside.some(w => w.watching)) return { ...own, watching: true, why: "outside-watcher", label: WORDS["outside-watcher"] };
  return { ...own, why: "outside-quiet", label: `Not watching: ${input.outside[0]!.why}` };
}
