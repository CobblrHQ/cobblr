// List print timelapses (digifab:list-timelapses): the handler its manifest entry names. Wired in ../index.ts.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { listTimelapses } from "../timelapse/timelapse-service.js";

export function registerListTimelapsesAction(): void {
  platform().actions.registerHandler("digifab.list-timelapses", async (ctx) => {
    const connectionId = typeof ctx.args?.connection_id === "string" && ctx.args.connection_id.trim() ? ctx.args.connection_id.trim() : undefined;
    const deviceId = typeof ctx.args?.device_id === "string" && ctx.args.device_id.trim() ? ctx.args.device_id.trim() : undefined;
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const items = await listTimelapses(db, { connectionId, deviceId, limit: 20 });
    if (!items.length) return { ok: true, summary: "No timelapses are kept yet.", data: { items } };
    const ready = items.filter((t) => t.video === "ready").length;
    return { ok: true, summary: `${items.length} ${items.length === 1 ? "timelapse" : "timelapses"}, newest first; ${ready} with a finished video.`, data: { items } };
  });
}
