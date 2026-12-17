// Look for a printer's camera again (digifab:find-camera): the handler its manifest entry names. The same
// look as the farm card's "Look again" (POST /failure/:connectionId/:deviceId/find-camera).
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { findPrinterCameraNow } from "../camera/camera-sweep.js";
import { cameraLabel } from "../camera/find-camera.js";

export function registerFindCameraAction(): void {
  platform().actions.registerHandler("digifab.find-camera", async (ctx) => {
    const connectionId = typeof ctx.args?.connection_id === "string" ? ctx.args.connection_id.trim() : "";
    const deviceId = typeof ctx.args?.device_id === "string" ? ctx.args.device_id.trim() : "";
    if (!connectionId || !deviceId) return { ok: false, error: "Say which printer: its connection and device, as read_fabrication_floor lists them." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const f = await findPrinterCameraNow(db, ctx.orgId, connectionId, deviceId);
    if (!f) return { ok: false, error: "That printer is not on the floor, or its connection did not answer." };
    return { ok: true, summary: `${cameraLabel(f)}. ${f.note}`, data: f };
  });
}
