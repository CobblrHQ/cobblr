// /api/v1/orgs/:slug/modules/digifab/fleet: the latest kept picture of a printer, for a program (#10043).
// /picture takes nothing new from the camera and stores nothing: what is answered is the picture already held for the
// watch and the print updates, with the time it was really taken. A token scoped printers:pictures reaches these
// two routes and nothing else (api/src/auth/scopes.ts).
import { byName } from "@cobblr/platform-contract/name-order";
import { Router, type Response } from "express";
import type { Kysely } from "kysely";
import { tenantContext, tenantDb, type DigifabDB } from "../../../db.js";
import { asyncHandler, requireRole } from "../../../api/util.js";
import { PICTURE_AGE_HEADER, PICTURE_SOURCE_HEADER, PICTURE_TAKEN_AT_HEADER, PRINTER_PICTURE_REASONS } from "@cobblr/platform-contract/printer-picture";
import { lastWatchPicture, newestPicture } from "../camera/newest-picture.js";
import { isPng } from "../camera/take-picture.js";
import { readPictureStatus } from "../camera/picture-status.js";
import { classify } from "../../../state.js";

export const printerPicturesRouter = Router({ mergeParams: true });

/** The printers whose camera Cobblr knows: names and ids, what a program needs to ask for a picture. */
printerPicturesRouter.get(
  "/printers",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const rows = await tenantDb(req).selectFrom("digifab_printer_cameras").select(["connection_id", "device_id", "name"]).orderBy(byName("name")).orderBy("device_id").execute();
    res.json({ items: rows.map((r) => ({ connection_id: r.connection_id, device_id: r.device_id, name: r.name ?? r.device_id })) });
  }),
);

/** What is known about the moment, as headers; what is not known is left out. The job is the feed's key for the
 *  whole print, never the file's name (a person's own text). */
function momentHeaders(res: Response, m: { state?: string | null; layer?: number | null; layers?: number | null; job?: string | null }): void {
  if (m.state) res.setHeader("X-Cobblr-State", m.state);
  if (m.layer != null) res.setHeader("X-Cobblr-Layer", String(m.layer));
  if (m.layers != null) res.setHeader("X-Cobblr-Layers", String(m.layers));
  if (m.job) res.setHeader("X-Cobblr-Job", m.job);
}

/** A Bambu's own report older than this says nothing about now (bambu-status-store keeps the same window). */
const BAMBU_NOW_MS = 90_000;
/** A device list older than this is not a printer in contact: the camera sweep reads every one about once a minute. */
const LIST_NOW_MS = 150_000;
const NOW_WORDS: Partial<Record<ReturnType<typeof classify>, string>> = { printing: "printing", paused: "paused", complete: "completed", error: "failed", idle: "idle" };

/** What the printer is doing now, from what is already kept (no driver, no camera), or null when that is unknown,
 *  old, or the printer is out of contact. A held picture keeps the state of its own moment, and after a print ends
 *  no new one comes: without this it would read as still printing. */
async function stateNow(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<string | null> {
  const [own, list] = await Promise.all([
    db.selectFrom("digifab_bambu_status").select(["state", "updated_at"]).where("connection_id", "=", connId).where("serial", "=", deviceId).executeTakeFirst(),
    db.selectFrom("digifab_fleet_device_cache").select(["devices", "fetched_at"]).where("connection_id", "=", connId).executeTakeFirst(),
  ]);
  const age = (at: Date) => Date.now() - new Date(at).getTime();
  const devices = !list ? [] : ((typeof list.devices === "string" ? JSON.parse(list.devices) : list.devices) as Array<{ id: string; state?: string | null }>);
  const listed = list && age(list.fetched_at) <= LIST_NOW_MS ? devices.find((d) => d.id === deviceId)?.state : null;
  if (listed && classify(listed) === "offline") return null;
  // A printer with its own reports is read from them alone: its account's list is coarser.
  const word = own ? (age(own.updated_at) <= BAMBU_NOW_MS ? own.state : null) : listed;
  return (word && NOW_WORDS[classify(word)]) || null;
}

// AI-ACTION: digifab:read-camera-picture
// Asked every few seconds by a program: three queries with a picture held, five without, no driver and no camera.
printerPicturesRouter.get(
  "/:connectionId/:deviceId/picture",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const { connectionId, deviceId } = req.params as { connectionId: string; deviceId: string };
    const db = tenantDb(req);
    // A printer of this workspace: the kept pictures are one memory for the whole server.
    const known = await db.selectFrom("digifab_printer_cameras").select("device_id").where("connection_id", "=", connectionId).where("device_id", "=", deviceId).executeTakeFirst();
    const kept = known ? await lastWatchPicture(db, connectionId, deviceId) : null;
    res.setHeader("Cache-Control", "private, no-cache");
    // On every answer, a 304 too: the picture can be the same while the printer is not.
    const now = known ? await stateNow(db, connectionId, deviceId) : null;
    if (now) res.setHeader("X-Cobblr-Printer-State", now);
    if (!kept?.jpeg.length) {
      const status = await readPictureStatus(db, connectionId, deviceId);
      const none = status.state === "none" ? { since: status.since, why: status.why } : { since: status.at, why: "the last picture is no longer kept" };
      // With no picture, only what the feed last read while a print ran or ended: its "idle" also covers "could not tell".
      const feed = await db.selectFrom("digifab_camera_feed").select(["last_state", "print_key"]).where("connection_id", "=", connectionId).where("device_id", "=", deviceId).executeTakeFirst();
      if (feed?.last_state && feed.last_state !== "idle") momentHeaders(res, { state: feed.last_state, job: feed.print_key });
      return void res.status(404).json({ error: { code: "no_picture", message: `No picture since ${none.since}: ${none.why}.`, ...none } });
    }
    const etag = `"${kept.at.getTime()}-${kept.jpeg.length}"`;
    res.setHeader("ETag", etag);
    res.setHeader("X-Cobblr-Taken-At", kept.at.toISOString());
    momentHeaders(res, { state: kept.print?.state, layer: kept.print?.layer, layers: kept.print?.totalLayers, job: kept.printKey });
    if (req.headers["if-none-match"] === etag) return void res.status(304).end();
    res.setHeader("Content-Type", isPng(kept.jpeg) ? "image/png" : "image/jpeg");
    res.end(kept.jpeg);
  }),
);

// AI-ACTION: digifab:read-camera-picture
// The picture an app shows of a printer: the newest there is by any route, with its age, or a reason from the closed
// list. Unlike /picture it may ask the camera; unlike /camera an old picture is answered, and says that it is one.
printerPicturesRouter.get(
  "/:connectionId/:deviceId/newest-picture",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin", "member")) return;
    const { connectionId, deviceId } = req.params as { connectionId: string; deviceId: string };
    const got = await newestPicture(tenantDb(req), tenantContext(req).org.id, connectionId, deviceId);
    res.setHeader("Cache-Control", "no-store");
    if (!got.picture) return void res.json({ available: false, code: got.reason, reason: PRINTER_PICTURE_REASONS[got.reason] });
    res.setHeader(PICTURE_TAKEN_AT_HEADER, got.takenAt.toISOString());
    res.setHeader(PICTURE_AGE_HEADER, String(Math.max(0, Math.round((Date.now() - got.takenAt.getTime()) / 1000))));
    res.setHeader(PICTURE_SOURCE_HEADER, got.live ? "live" : "kept");
    res.setHeader("Content-Type", isPng(got.picture) ? "image/png" : "image/jpeg");
    res.end(got.picture);
  }),
);
