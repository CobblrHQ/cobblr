// The feed's ports, wired to the platform: what a printer is doing now, and its camera.
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { DigifabDB } from "../../../db.js";
import { buildDriverById } from "../../../jobs-core.js";
import { fetchDevicesCached } from "../../../api/fleet-device-cache.js";
import { classify } from "../../../state.js";
import { getBambuStatusMap } from "../bambu/bambu-status-store.js";
import type { FeedPorts, FeedPrint } from "./camera-feed.js";
import { takeCameraPicture } from "./take-picture.js";

/** The state words every reader uses: printing, paused, completed, failed, idle. */
export function feedState(raw: string | null | undefined): string {
  const k = classify(raw ?? "");
  return k === "complete" ? "completed" : k === "error" ? "failed" : k === "unknown" || k === "offline" ? "idle" : k;
}

export const toFeedPrint = (p: Omit<FeedPrint, "printing" | "state"> & { state: string | null }): FeedPrint => {
  const state = feedState(p.state);
  return { ...p, state, printing: state === "printing" || state === "paused" };
};

export async function readFeedPrint(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<FeedPrint | null> {
  const conn = await platform().devices.connections().get(orgId, connId);
  if (!conn) return null;
  if (conn.type === "bambu") {
    // The cloud stream is the printer's own word, and it says so for a print started in Bambu Studio too.
    const live = (await getBambuStatusMap(db, connId)).get(deviceId);
    if (live) {
      const link = await db.selectFrom("digifab_device_links").select(["remote_device_name", "machine_label"]).where("connection_id", "=", connId).where("remote_device_id", "=", deviceId).executeTakeFirst();
      return toFeedPrint({ state: live.state, name: link?.machine_label || link?.remote_device_name || deviceId, file: null, percent: live.progress, layer: live.layer_num, totalLayers: live.total_layers, remainingMin: live.remaining_min, nozzle: live.temps.nozzle?.actual ?? null, bed: live.temps.bed?.actual ?? null });
    }
  }
  const driver = await buildDriverById(db, orgId, connId);
  if (!driver) return null;
  const device = (await fetchDevicesCached(db, driver, connId)).devices.find((d) => d.id === deviceId);
  if (!device) return null;
  return toFeedPrint({
    state: device.state ?? null,
    name: device.name,
    file: null,
    percent: device.job?.fractionPrinted != null ? device.job.fractionPrinted * 100 : null,
    layer: device.job?.currentLayer ?? null,
    totalLayers: null,
    remainingMin: device.job?.timeLeftSec != null ? Math.ceil(device.job.timeLeftSec / 60) : null,
    nozzle: device.temps?.nozzle?.actual ?? null,
    bed: device.temps?.bed?.actual ?? null,
  });
}

export async function printingCobblrJob(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<{ id: string } | null> {
  return (await db.selectFrom("digifab_jobs").select("id").where("connection_id", "=", connId).where("target_device", "=", deviceId).where("status", "in", ["printing", "paused"]).orderBy("updated_at", "desc").executeTakeFirst()) ?? null;
}

export const feedPorts: FeedPorts = {
  readPrint: readFeedPrint,
  takePicture: takeCameraPicture,
  cobblrJob: printingCobblrJob,
  now: () => new Date(),
};
