// Set a printer's timelapse (digifab:set-printer-timelapse): the handler its manifest entry names. Wired in ../index.ts.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { printerWantsTimelapse, setPrinterTimelapse } from "../timelapse/timelapse-store.js";

const MODES: Record<string, boolean | null> = { on: true, off: false, workspace: null };

export function registerSetPrinterTimelapseAction(): void {
  platform().actions.registerHandler("digifab.set-printer-timelapse", async (ctx) => {
    const connectionId = typeof ctx.args?.connection_id === "string" ? ctx.args.connection_id.trim() : "";
    const deviceId = typeof ctx.args?.device_id === "string" ? ctx.args.device_id.trim() : "";
    const mode = typeof ctx.args?.mode === "string" ? ctx.args.mode.trim().toLowerCase() : "";
    if (!connectionId || !deviceId) return { ok: false, error: "Say which printer: its connection and device, as read_fabrication_floor lists them." };
    if (!(mode in MODES)) return { ok: false, error: "Say on, off, or workspace (follow the workspace setting)." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const row = await db.selectFrom("digifab_device_settings").select("timelapse").where("connection_id", "=", connectionId).where("remote_device_id", "=", deviceId).executeTakeFirst();
    const was = row?.timelapse ?? null;
    await setPrinterTimelapse(db, connectionId, deviceId, MODES[mode]!);
    const on = await printerWantsTimelapse(db, connectionId, deviceId);
    return {
      ok: true,
      summary: on ? "This printer makes a timelapse of each print." : "This printer makes no timelapse.",
      data: { on, before: { connection_id: connectionId, device_id: deviceId, mode: was === null ? "workspace" : was ? "on" : "off" } },
    };
  });
  platform().actions.registerUndo("digifab.set-printer-timelapse", (result) => {
    const d = result as { ok?: unknown; data?: { before?: Record<string, unknown> } } | null;
    if (d?.ok !== true || !d.data?.before) return null;
    return { action_id: "digifab:set-printer-timelapse", args: d.data.before };
  });
}
