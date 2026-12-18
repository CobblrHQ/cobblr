// /api/v1/orgs/:slug/modules/digifab/timelapse — the pictures a printer with a
// camera made while it printed, the video at the end, and the settings that
// decide who gets one. A picture shows the room, so every read goes through the
// workspace's own rows first and only then to the file store, by an id those
// rows hold.
import { Router } from "express";
import { z } from "zod";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { tenantContext, tenantDb } from "../../../db.js";
import { asyncHandler, badBody, requireRole } from "../../../api/util.js";
import { getTimelapse, listTimelapses, readFrameBytes, readThumbBytes, readVideoBytes, storageUsed } from "../timelapse/timelapse-service.js";
import { declinePrompt, platformFiles, printerWantsTimelapse, readSettings, setPrinterTimelapse, writeSettings } from "../timelapse/timelapse-store.js";
import { timelapseReader } from "../timelapse/timelapse-reader.js";

export const timelapseRouter = Router({ mergeParams: true });

export const SettingsBody = z.object({
  enabled: z.boolean().optional(),
  max_mb: z.number().int().min(100).max(1_000_000).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  picture_days: z.number().int().min(1).max(3650).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  video_days: z.number().int().min(1).max(3650).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
});

timelapseRouter.get(
  "/settings",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const db = tenantDb(req);
    res.json({ ...(await readSettings(db)), used: await storageUsed(db) });
  }),
);

// AI-ACTION: digifab:set-timelapse
timelapseRouter.put(
  "/settings",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:set-timelapse"))) return;
    const p = SettingsBody.safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    res.json(await writeSettings(tenantDb(req), p.data));
  }),
);

// The one-time prompt's "not now": the workspace has answered and nothing switches on.
// AI-ACTION: digifab:set-timelapse
timelapseRouter.post(
  "/settings/decline",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:set-timelapse"))) return;
    res.json(await declinePrompt(tenantDb(req)));
  }),
);

timelapseRouter.get(
  "/printers/:connectionId/:deviceId",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const db = tenantDb(req);
    const own = await db.selectFrom("digifab_device_settings").select("timelapse").where("connection_id", "=", req.params.connectionId!).where("remote_device_id", "=", req.params.deviceId!).executeTakeFirst();
    res.json({ own: own?.timelapse ?? null, on: await printerWantsTimelapse(db, req.params.connectionId!, req.params.deviceId!) });
  }),
);

// AI-ACTION: digifab:set-printer-timelapse
timelapseRouter.put(
  "/printers/:connectionId/:deviceId",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:set-printer-timelapse"))) return;
    const p = z.object({ enabled: z.boolean().nullable() }).safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    const db = tenantDb(req);
    await setPrinterTimelapse(db, req.params.connectionId!, req.params.deviceId!, p.data.enabled);
    res.json({ own: p.data.enabled, on: await printerWantsTimelapse(db, req.params.connectionId!, req.params.deviceId!) });
  }),
);

timelapseRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const q = z.object({ connection_id: z.string().max(100).optional(), device_id: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }).safeParse(req.query);
    if (!q.success) return void badBody(res, q.error);
    res.json({ items: await listTimelapses(tenantDb(req), { connectionId: q.data.connection_id, deviceId: q.data.device_id, limit: q.data.limit }) });
  }),
);

timelapseRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const t = await getTimelapse(tenantDb(req), req.params.id!);
    if (!t) return void res.status(404).json({ error: { code: "not_found", message: "timelapse not found" } });
    res.json(t);
  }),
);

/** One picture's bytes, found through this workspace's own row first. */
timelapseRouter.get(
  "/:id/frames/:frameId/raw",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const bytes = await readFrameBytes(tenantDb(req), platformFiles(), tenantContext(req).org.id, req.params.id!, req.params.frameId!);
    if (!bytes) return void res.status(404).json({ error: { code: "not_found", message: "picture not found" } });
    res.set("Cache-Control", "private, max-age=3600").type("image/jpeg").send(bytes);
  }),
);

timelapseRouter.get(
  "/:id/thumb",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const bytes = await readThumbBytes(tenantDb(req), platformFiles(), tenantContext(req).org.id, req.params.id!);
    if (!bytes) return void res.status(404).json({ error: { code: "not_found", message: "no thumbnail" } });
    res.set("Cache-Control", "private, max-age=3600").type("image/jpeg").send(bytes);
  }),
);

timelapseRouter.get(
  "/:id/video",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const v = await readVideoBytes(tenantDb(req), platformFiles(), tenantContext(req).org.id, req.params.id!);
    if (!v) return void res.status(404).json({ error: { code: "not_found", message: "this timelapse has no video" } });
    res.set("Cache-Control", "private, max-age=3600").set("Content-Disposition", `attachment; filename="timelapse-${v.startedAt.toISOString().slice(0, 10)}.avi"`).type("video/x-msvideo").send(v.bytes);
  }),
);

// Removing a timelapse deletes pictures of the workshop for good; no undo can bring them back.
// AI-REACH: exempt — deletes kept pictures of the workshop for good; a person's call, never a chat's
timelapseRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const db = tenantDb(req);
    const orgId = tenantContext(req).org.id;
    const files = platformFiles();
    const t = await db.selectFrom("digifab_timelapses").select(["id", "video_file_id"]).where("id", "=", req.params.id!).executeTakeFirst();
    if (!t) return void res.status(404).json({ error: { code: "not_found", message: "timelapse not found" } });
    const frames = await db.selectFrom("digifab_timelapse_frames").select("file_id").where("timelapse_id", "=", t.id).execute();
    await db.deleteFrom("digifab_timelapses").where("id", "=", t.id).execute();
    for (const id of new Set([...frames.map((f) => f.file_id), ...(t.video_file_id ? [t.video_file_id] : [])])) {
      const used = (await db.selectFrom("digifab_timelapse_frames").select("id").where("file_id", "=", id).limit(1).executeTakeFirst()) || (await db.selectFrom("digifab_print_posts").select("id").where("photo_file_id", "=", id).limit(1).executeTakeFirst());
      if (!used) await files.remove(orgId, id).catch(() => {});
    }
    res.status(204).end();
  }),
);

/** The person at the page said the bed is clear: keep a picture of it (best effort, never blocks the answer). */
export async function saveBedClearFor(orgId: string, connectionId: string, deviceId: string, who: { name: string; userId: string | null }): Promise<void> {
  try {
    await timelapseReader()?.saveBedClear(orgId, connectionId, deviceId, who);
  } catch {
    /* a missing picture never stops a bed being cleared */
  }
}
