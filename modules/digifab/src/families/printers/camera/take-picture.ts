// The only place a printer's camera is asked for a picture on the feed's behalf: the camera it was found
// through, in the order cameraSourceFor says (a Bambu's own camera over the bridge, an address a person
// typed, then the camera its manager names).
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { cameraSourceFor, frameFromAddress } from "../../../camera-frame.js";
import { buildDriverById } from "../../../jobs-core.js";
import { fetchDevicesCached } from "../../../api/fleet-device-cache.js";
import { bambuCameraDriverFor } from "../bambu/bambu-lan.js";

export async function takeCameraPicture(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<Buffer | null> {
  const lan = await bambuCameraDriverFor(orgId, connId, deviceId).catch(() => null);
  const setting = await db.selectFrom("digifab_device_settings").select("camera_url").where("connection_id", "=", connId).where("remote_device_id", "=", deviceId).executeTakeFirst();
  const source = await cameraSourceFor(
    lan,
    setting?.camera_url,
    () => buildDriverById(db, orgId, connId),
    async (driver) => (await fetchDevicesCached(db, driver, connId)).devices.find((d) => d.id === deviceId)?.camera_url,
  );
  if (!source) return null;
  if ("address" in source) {
    const frame = await frameFromAddress(source.address);
    return frame?.type === "image/jpeg" ? frame.bytes : null;
  }
  const jpeg = await source.driver.getCameraFrame!();
  // A manager's picture can be a PNG (PrusaLink's is): the readers take JPEGs.
  return jpeg && jpeg.length && jpeg[0] === 0xff && jpeg[1] === 0xd8 ? jpeg : null;
}
