// Turn one printer's camera watch on or off (digifab:set-camera-watch): the handler its manifest entry names.
// The same write as the printer's switch on the farm card (PUT /failure/:connectionId/:deviceId/camera-watch).
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { printerWatchSwitches, setPrinterCameraWatch } from "../camera/camera-watch.js";

const watchWord = (v: unknown): boolean | null | undefined => (v === true || v === "true" || v === "on" ? true : v === false || v === "false" || v === "off" ? false : v === null || v === "default" || v === "workspace" ? null : undefined);

export function registerSetCameraWatchAction(): void {
  platform().actions.registerHandler("digifab.set-camera-watch", async (ctx) => {
    const connectionId = typeof ctx.args?.connection_id === "string" ? ctx.args.connection_id.trim() : "";
    const deviceId = typeof ctx.args?.device_id === "string" ? ctx.args.device_id.trim() : "";
    const watch = watchWord(ctx.args?.watch);
    if (!connectionId || !deviceId) return { ok: false, error: "Say which printer: its connection and device, as read_fabrication_floor lists them." };
    if (watch === undefined) return { ok: false, error: "Say on, off, or default (to follow what the workspace chose)." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const before = (await printerWatchSwitches(db)).get(`${connectionId}:${deviceId}`) ?? null;
    await setPrinterCameraWatch(db, connectionId, deviceId, watch);
    return {
      ok: true,
      summary: watch === true ? "This printer's camera is watched for failures." : watch === false ? "This printer's camera is no longer watched for failures." : "This printer follows what the workspace chose for watching cameras.",
      data: { before: { connection_id: connectionId, device_id: deviceId, watch: before === null ? "default" : before } },
    };
  });
  platform().actions.registerUndo("digifab.set-camera-watch", (result) => {
    const d = result as { ok?: unknown; data?: { before?: Record<string, unknown> } } | null;
    if (d?.ok !== true || !d.data?.before) return null;
    return { action_id: "digifab:set-camera-watch", args: d.data.before };
  });
}
