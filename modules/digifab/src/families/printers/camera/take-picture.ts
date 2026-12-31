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
/** `none`: no camera is known for the printer, as opposed to one that did not answer. */
export type BytesTaken = { bytes: Buffer } | { bytes: null; none: boolean; why: string };

export const isPng = (b: Buffer): boolean => b[0] === 0x89 && b[1] === 0x50;
const isJpeg = (b: Buffer): boolean => b[0] === 0xff && b[1] === 0xd8;

/** One picture as the camera gave it, a JPEG or a PNG (PrusaLink's is one), or the one short reason there is none. */
export async function takeCameraBytesOrWhy(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<BytesTaken> {
  const lan = await bambuCameraDriverFor(orgId, connId, deviceId).catch(() => null);
  const setting = await db.selectFrom("digifab_device_settings").select("camera_url").where("connection_id", "=", connId).where("remote_device_id", "=", deviceId).executeTakeFirst();
  let source: Awaited<ReturnType<typeof cameraSourceFor>>;
  try {
    source = await cameraSourceFor(
      lan,
      setting?.camera_url,
      () => buildDriverById(db, orgId, connId),
      async (driver) => (await fetchDevicesCached(db, driver, connId)).devices.find((d) => d.id === deviceId)?.camera_url,
    );
  } catch {
    return { bytes: null, none: false, why: "the printer's manager did not answer" };
  }
  if (!source) return { bytes: null, none: true, why: "no camera is set up for this printer" };
  if ("address" in source) {
    const bytes = await oneGrabAtATime(`${connId}:${deviceId}`, async () => (await frameFromAddress(source.address))?.bytes ?? null).catch(() => null);
    return bytes?.length ? { bytes } : { bytes: null, none: false, why: "the camera address did not answer with a picture" };
  }
  const driver = source.driver;
  const bytes = await oneGrabAtATime(`${connId}:${deviceId}`, async () => {
    const f = await driver.getCameraFrame!();
    return f && f.length && (isJpeg(f) || isPng(f)) ? f : null;
  }).catch(() => null);
  if (bytes?.length) return { bytes };
  const through = lan && driver === lan ? await bridgeLabel(orgId) : "its manager";
  return { bytes: null, none: false, why: `the camera did not answer through ${through}` };
}

/** One JPEG, or the one short reason there is none, worded for a message ("the camera did not answer through the bridge"). */
export async function takeCameraPictureOrWhy(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<PictureTaken> {
  const got = await takeCameraBytesOrWhy(db, orgId, connId, deviceId);
  if (!got.bytes) return { jpeg: null, why: got.why };
  // The readers take JPEGs.
  return isPng(got.bytes) ? { jpeg: null, why: "the camera gives a kind of picture the watch can't read" } : { jpeg: got.bytes };
}

export async function takeCameraPicture(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<Buffer | null> {
  return (await takeCameraPictureOrWhy(db, orgId, connId, deviceId)).jpeg;
}
