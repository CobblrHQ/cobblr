// The latest picture a printer's camera gave, and when (digifab:read-camera-picture): what the printer's page shows,
// asked by an assistant. It takes nothing new from the camera and changes nothing; when there is none it says since when and why.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { lastWatchPicture } from "../camera/newest-picture.js";
import { readPictureStatus } from "../camera/picture-status.js";

export function registerReadCameraPictureAction(): void {
  platform().actions.registerHandler("digifab.read-camera-picture", async (ctx) => {
    const connectionId = typeof ctx.args?.connection_id === "string" ? ctx.args.connection_id.trim() : "";
    const deviceId = typeof ctx.args?.device_id === "string" ? ctx.args.device_id.trim() : "";
    if (!connectionId || !deviceId) return { ok: false, error: "Say which printer: its connection and device, as read_fabrication_floor lists them." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const kept = await lastWatchPicture(db, connectionId, deviceId);
    if (kept?.jpeg.length) {
      // Nothing is stored: the picture is read where it is held, at the printer's picture route (api/pictures.ts).
      const picture = `/modules/digifab/fleet/${encodeURIComponent(connectionId)}/${encodeURIComponent(deviceId)}/picture`;
      return { ok: true, summary: `The printer's latest picture was taken at ${kept.at.toISOString()}.`, data: { taken_at: kept.at.toISOString(), picture } };
    }
    const status = await readPictureStatus(db, connectionId, deviceId);
    if (status.state === "taken") return { ok: true, summary: `The printer's last picture was taken at ${status.at}; it is no longer kept.`, data: { taken_at: status.at } };
    return { ok: true, summary: `No picture since ${status.since}: ${status.why}.`, data: { taken_at: null, since: status.since, why: status.why } };
  });
}
