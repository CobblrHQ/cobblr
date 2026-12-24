// The only place a printer's camera is asked for a picture on the feed's behalf: the camera it was found
// through, in the order cameraSourceFor says (a Bambu's own camera over the bridge, an address a person
// typed, then the camera its manager names).
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { cameraSourceFor, frameFromAddress } from "../../../camera-frame.js";
import { buildDriverById } from "../../../jobs-core.js";
import { fetchDevicesCached } from "../../../api/fleet-device-cache.js";
import { platform } from "@cobblr/platform-contract";
import { bambuCameraDriverFor } from "../bambu/bambu-lan.js";
import { oneGrabAtATime } from "./camera-once.js";

/** The label of the bridge a workspace's printers are reached through (its default bridge: the one a Bambu's LAN driver rides), or "the bridge". */
export async function bridgeLabel(orgId: string): Promise<string> {
  try {
    const all = await platform().edge.listBridges(orgId);
    const named = (all.find((b) => b.bridge == null) ?? all[0])?.name;
    return named?.trim() ? named.trim() : "the bridge";
  } catch {
    return "the bridge";
  }
}

export type PictureTaken = { jpeg: Buffer } | { jpeg: null; why: string };

/** One picture, or the one short reason there is none, worded for a message ("the camera did not answer through the bridge"). */
export async function takeCameraPictureOrWhy(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<PictureTaken> {
  const lan = await bambuCameraDriverFor(orgId, connId, deviceId).catch(() => null);
  const setting = await db.selectFrom("digifab_device_settings").select("camera_url").where("connection_id", "=", connId).where("remote_device_id", "=", deviceId).executeTakeFirst();
  const source = await cameraSourceFor(
    lan,
    setting?.camera_url,
    () => buildDriverById(db, orgId, connId),
    async (driver) => (await fetchDevicesCached(db, driver, connId)).devices.find((d) => d.id === deviceId)?.camera_url,
  ).catch(() => null);
  if (!source) return { jpeg: null, why: "no camera is set up for this printer" };
  if ("address" in source) {
    const frame = await oneGrabAtATime(`${connId}:${deviceId}`, async () => { const f = await frameFromAddress(source.address); return f?.type === "image/jpeg" ? f.bytes : null; }).catch(() => null);
    return frame ? { jpeg: frame } : { jpeg: null, why: "the camera address did not answer with a picture" };
  }
  // A manager's picture can be a PNG (PrusaLink's is): the readers take JPEGs.
  const jpeg = await oneGrabAtATime(`${connId}:${deviceId}`, async () => {
    const f = await source.driver.getCameraFrame!();
    return f && f.length && f[0] === 0xff && f[1] === 0xd8 ? f : null;
  }).catch(() => null);
  if (jpeg) return { jpeg };
  const through = lan && source.driver === lan ? await bridgeLabel(orgId) : "its manager";
  return { jpeg: null, why: `the camera did not answer through ${through}` };
}

export async function takeCameraPicture(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<Buffer | null> {
  return (await takeCameraPictureOrWhy(db, orgId, connId, deviceId)).jpeg;
}
