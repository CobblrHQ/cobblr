// Turn a printer's "Purge only when the filament changes" on or off (digifab:set-purge-on-change): the handler its manifest entry names. Wired in ../index.ts.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { printerPurgesOnChange, setPrinterPurgesOnChange } from "../bambu/purge-setting.js";

export function registerSetPurgeOnChangeAction(): void {
  platform().actions.registerHandler("digifab.set-purge-on-change", async (ctx) => {
    const connectionId = typeof ctx.args?.connection_id === "string" ? ctx.args.connection_id.trim() : "";
    const deviceId = typeof ctx.args?.device_id === "string" ? ctx.args.device_id.trim() : "";
    const mode = typeof ctx.args?.mode === "string" ? ctx.args.mode.trim().toLowerCase() : "";
    if (!connectionId || !deviceId) return { ok: false, error: "Say which printer: its connection and device, as read_fabrication_floor lists them." };
    if (mode !== "on" && mode !== "off") return { ok: false, error: "Say on or off." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const was = await printerPurgesOnChange(db, connectionId, deviceId);
    await setPrinterPurgesOnChange(db, connectionId, deviceId, mode === "on");
    const on = await printerPurgesOnChange(db, connectionId, deviceId);
    return {
      ok: true,
      summary: on ? "This printer's start purge now follows the filament: none for the same filament, a short one for a darker colour." : "This printer's files are sent as they are, with Bambu's own purge.",
      data: { on, before: { connection_id: connectionId, device_id: deviceId, mode: was ? "on" : "off" } },
    };
  });
  platform().actions.registerUndo("digifab.set-purge-on-change", (result) => {
    const d = result as { ok?: unknown; data?: { before?: Record<string, unknown> } } | null;
    if (d?.ok !== true || !d.data?.before) return null;
    return { action_id: "digifab:set-purge-on-change", args: d.data.before };
  });
}
