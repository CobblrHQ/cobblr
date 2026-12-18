// Keeping a timelapse: the pictures in the platform's file store (private to the
// workspace, behind its tenant boundary), and what each one is in the workspace's
// own database. The store never reads another workspace: every call takes one
// workspace's database and one workspace's id, and a file is only ever asked for
// by the id that workspace's own rows hold.
import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { DigifabDB } from "../../../db.js";
import "../db.js";
import type { PrinterPicture, PrinterMoment } from "./moment.js";
import { planPrune, type KeptThing } from "./timelapse-policy.js";

/** The file store, as a timelapse uses it. The platform's is the real one; a test passes its own. */
export interface TimelapseFiles {
  write(orgId: string, source: Uint8Array | { path: string; size: number }, opts: { filename: string; mimeType: string }, folder?: string): Promise<string | null>;
  read(orgId: string, fileId: string): Promise<Buffer | null>;
  /** Remove a file and its bytes now. */
  remove(orgId: string, fileId: string): Promise<void>;
}

const FOLDER = "Timelapses";
const folderCache = new Map<string, string>();

export function platformFiles(): TimelapseFiles {
  return {
    async write(orgId, source, opts, folder) {
      const w = await platform().files.write(orgId, source as never, opts);
      if (!w) return null;
      if (folder) {
        try {
          const key = `${orgId}:${folder}`;
          let id = folderCache.get(key);
          if (!id) {
            id = (await platform().files.ensureFolder(orgId, [folder])) ?? undefined;
            if (id) folderCache.set(key, id);
          }
          if (id) await platform().files.fileInto(orgId, w.fileId, id);
        } catch {
          /* a picture that stays at the top of Files is still kept */
        }
      }
      return w.fileId;
    },
    async read(orgId, fileId) {
      const f = await platform().files.read(orgId, fileId, "original");
      return f ? Buffer.from(f.bytes) : null;
    },
    async remove(orgId, fileId) {
      await platform().files.removeForGood(orgId, fileId);
    },
  };
}

// ── settings ─────────────────────────────────────────────────────────────────
export interface TimelapseSettings {
  enabled: boolean;
  /** False until a person answered the one-time prompt: the floor asks, nothing is switched on. */
  chosen: boolean;
  max_mb: number;
  picture_days: number;
  video_days: number;
}
export const DEFAULT_SETTINGS: TimelapseSettings = { enabled: false, chosen: false, max_mb: 4096, picture_days: 30, video_days: 365 };

export async function readSettings(db: Kysely<DigifabDB>): Promise<TimelapseSettings> {
  const r = await db.selectFrom("digifab_timelapse_settings").selectAll().where("id", "=", true).executeTakeFirst();
  if (!r) return { ...DEFAULT_SETTINGS };
  return { enabled: !!r.enabled, chosen: r.chosen_at != null, max_mb: Number(r.max_mb), picture_days: Number(r.picture_days), video_days: Number(r.video_days) };
}

export async function writeSettings(db: Kysely<DigifabDB>, change: Partial<Pick<TimelapseSettings, "enabled" | "max_mb" | "picture_days" | "video_days">>): Promise<TimelapseSettings> {
  const now = new Date();
  const patch = { ...change, chosen_at: now, updated_at: now };
  await db
    .insertInto("digifab_timelapse_settings")
    .values({ id: true, ...patch })
    .onConflict((oc) => oc.column("id").doUpdateSet(patch))
    .execute();
  return readSettings(db);
}

/** The one-time prompt's "not now": the workspace has answered, and nothing is switched on. */
export async function declinePrompt(db: Kysely<DigifabDB>): Promise<TimelapseSettings> {
  return writeSettings(db, { enabled: false });
}

/** Does this printer get a timelapse: its own switch, else the workspace's. */
export async function printerWantsTimelapse(db: Kysely<DigifabDB>, connectionId: string, serial: string, settings?: TimelapseSettings): Promise<boolean> {
  const own = await db.selectFrom("digifab_device_settings").select("timelapse").where("connection_id", "=", connectionId).where("remote_device_id", "=", serial).executeTakeFirst();
  if (own?.timelapse != null) return own.timelapse;
  return (settings ?? (await readSettings(db))).enabled;
}

export async function setPrinterTimelapse(db: Kysely<DigifabDB>, connectionId: string, serial: string, value: boolean | null): Promise<void> {
  await db
    .insertInto("digifab_device_settings")
    .values({ connection_id: connectionId, remote_device_id: serial, camera_url: null, grid_x: null, grid_y: null, sort_order: null, hour_rate: null, hour_rate_currency: null, timelapse: value })
    .onConflict((oc) => oc.columns(["connection_id", "remote_device_id"]).doUpdateSet({ timelapse: value, updated_at: new Date() }))
    .execute();
}

// ── frames ───────────────────────────────────────────────────────────────────
export interface FrameMeta {
  kind?: "layer" | "bed-clear";
  confirmedBy?: string | null;
  confirmedByUser?: string | null;
}

async function timelapseFor(db: Kysely<DigifabDB>, p: PrinterPicture): Promise<string> {
  const m = p.moment;
  const row = await db
    .insertInto("digifab_timelapses")
    .values({ connection_id: p.connectionId, serial: p.deviceId, print_key: m.printKey!, job_id: m.jobId, title: m.title, started_at: p.at, total_layers: m.totalLayers })
    .onConflict((oc) => oc.columns(["connection_id", "serial", "print_key"]).doUpdateSet({ title: sql`coalesce(digifab_timelapses.title, excluded.title)`, job_id: sql`coalesce(digifab_timelapses.job_id, excluded.job_id)` }))
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

/** Keep one picture of a print. False when the file store would not take it. */
export async function keepPicture(db: Kysely<DigifabDB>, files: TimelapseFiles, p: PrinterPicture): Promise<boolean> {
  if (!p.moment.printKey) return false;
  const timelapseId = await timelapseFor(db, p);
  const fileId = await files.write(p.orgId, p.jpeg, { filename: `timelapse-${p.at.toISOString().replace(/[:.]/g, "-")}.jpg`, mimeType: "image/jpeg" }, FOLDER);
  if (!fileId) return false;
  await insertFrame(db, timelapseId, fileId, p.jpeg.length, p.at, p.moment, {});
  await db
    .updateTable("digifab_timelapses")
    .set({ frame_count: sql`frame_count + 1`, total_layers: p.moment.totalLayers ?? sql`total_layers` })
    .where("id", "=", timelapseId)
    .execute();
  return true;
}

async function insertFrame(db: Kysely<DigifabDB>, timelapseId: string, fileId: string, bytes: number, at: Date, m: PrinterMoment, meta: FrameMeta): Promise<void> {
  await db
    .insertInto("digifab_timelapse_frames")
    .values({
      timelapse_id: timelapseId, file_id: fileId, kind: meta.kind ?? "layer", taken_at: at, layer: m.layer, total_layers: m.totalLayers, state: m.state,
      bed_c: m.bedC, nozzle_c: m.nozzleC, light: m.light, bytes, confirmed_by: meta.confirmedBy ?? null, confirmed_by_user: meta.confirmedByUser ?? null,
    })
    .execute();
}

/** A person said the bed is clear: keep the picture, with who said it, on the print before it. */
export async function keepBedClearPicture(db: Kysely<DigifabDB>, files: TimelapseFiles, p: PrinterPicture, who: { name: string; userId: string | null }): Promise<boolean> {
  const before = await db
    .selectFrom("digifab_timelapses")
    .select("id")
    .where("connection_id", "=", p.connectionId)
    .where("serial", "=", p.deviceId)
    .orderBy("started_at", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!before) return false;
  const fileId = await files.write(p.orgId, p.jpeg, { filename: `bed-clear-${p.at.toISOString().replace(/[:.]/g, "-")}.jpg`, mimeType: "image/jpeg" }, FOLDER);
  if (!fileId) return false;
  await insertFrame(db, before.id, fileId, p.jpeg.length, p.at, p.moment, { kind: "bed-clear", confirmedBy: who.name, confirmedByUser: who.userId });
  return true;
}

export interface LastFrame { printKey: string; at: Date; layer: number | null }

export async function lastFrameOf(db: Kysely<DigifabDB>, connectionId: string, serial: string, printKey: string): Promise<LastFrame | null> {
  const r = await db
    .selectFrom("digifab_timelapse_frames as f")
    .innerJoin("digifab_timelapses as t", "t.id", "f.timelapse_id")
    .select(["f.taken_at", "f.layer"])
    .where("t.connection_id", "=", connectionId)
    .where("t.serial", "=", serial)
    .where("t.print_key", "=", printKey)
    .where("f.kind", "=", "layer")
    .orderBy("f.taken_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return r ? { printKey, at: new Date(r.taken_at), layer: r.layer } : null;
}

// ── the end of a print ───────────────────────────────────────────────────────
/** Close a print's timelapse and pick its thumbnail: the last-layer picture, which is kept as long as the video.
 *  Returns the timelapse id when there was one to close. */
export async function closeTimelapse(db: Kysely<DigifabDB>, connectionId: string, serial: string, printKey: string, state: string, at: Date): Promise<string | null> {
  const t = await db.selectFrom("digifab_timelapses").select(["id", "ended_at"]).where("connection_id", "=", connectionId).where("serial", "=", serial).where("print_key", "=", printKey).executeTakeFirst();
  if (!t) return null;
  const last = await db
    .selectFrom("digifab_timelapse_frames")
    .select("id")
    .where("timelapse_id", "=", t.id)
    .where("kind", "=", "layer")
    .orderBy("taken_at", "desc")
    .limit(1)
    .executeTakeFirst();
  if (last) await db.updateTable("digifab_timelapse_frames").set({ keep: true }).where("id", "=", last.id).execute();
  await db
    .updateTable("digifab_timelapses")
    .set({ ended_at: t.ended_at ?? at, end_state: state, thumb_frame_id: last?.id ?? null, video_status: sql`case when video_status = 'none' then 'queued' else video_status end` })
    .where("id", "=", t.id)
    .execute();
  return t.id;
}

// ── retention ────────────────────────────────────────────────────────────────
/** Remove a file only when no row of this workspace still names it (the store keeps identical bytes once). */
async function removeIfUnused(db: Kysely<DigifabDB>, files: TimelapseFiles, orgId: string, fileId: string): Promise<void> {
  const frame = await db.selectFrom("digifab_timelapse_frames").select("id").where("file_id", "=", fileId).limit(1).executeTakeFirst();
  const video = await db.selectFrom("digifab_timelapses").select("id").where("video_file_id", "=", fileId).limit(1).executeTakeFirst();
  const post = await db.selectFrom("digifab_print_posts").select("id").where("photo_file_id", "=", fileId).limit(1).executeTakeFirst();
  if (!frame && !video && !post) await files.remove(orgId, fileId).catch(() => {});
}

/** Apply the size and age limits: pictures oldest first, then videos oldest first, and never a
 *  picture of a print still running or whose video is not built yet. Returns how many things went. */
export async function pruneTimelapses(db: Kysely<DigifabDB>, files: TimelapseFiles, orgId: string, now = new Date()): Promise<number> {
  const s = await readSettings(db);
  const things: KeptThing[] = [];
  const frames = await db
    .selectFrom("digifab_timelapse_frames as f")
    .innerJoin("digifab_timelapses as t", "t.id", "f.timelapse_id")
    .select(["f.id", "f.bytes", "f.taken_at", "f.keep", "f.kind", "t.ended_at", "t.video_status", "t.video_file_id"])
    // list-cap-ok: retention has to see every kept picture to stay under the limit
    .execute();
  for (const f of frames) {
    // The thumbnail is part of the video; a bed-clear picture is a picture like the rest.
    const part = f.keep && f.video_file_id != null;
    const building = f.ended_at == null || f.video_status === "queued" || f.video_status === "building";
    things.push({ id: `f:${f.id}`, kind: part ? "video" : "picture", bytes: Number(f.bytes), at: new Date(f.taken_at), inUse: building });
  }
  const videos = await db.selectFrom("digifab_timelapses").select(["id", "video_bytes", "ended_at", "video_file_id"]).where("video_file_id", "is not", null).execute();
  for (const v of videos) things.push({ id: `v:${v.id}`, kind: "video", bytes: Number(v.video_bytes), at: new Date(v.ended_at ?? now), inUse: false });
  const posts = await db.selectFrom("digifab_print_posts").select(["id", "photo_bytes", "posted_at", "photo_file_id"]).execute();
  for (const p of posts) things.push({ id: `p:${p.id}`, kind: "picture", bytes: Number(p.photo_bytes), at: new Date(p.posted_at), inUse: false });

  const drop = planPrune(things, { maxBytes: s.max_mb * 1024 * 1024, pictureDays: s.picture_days, videoDays: s.video_days }, now);
  for (const key of drop) {
    const id = key.slice(2);
    if (key.startsWith("f:")) {
      const f = await db.selectFrom("digifab_timelapse_frames").select(["file_id"]).where("id", "=", id).executeTakeFirst();
      await db.updateTable("digifab_timelapses").set({ thumb_frame_id: null }).where("thumb_frame_id", "=", id).execute();
      await db.deleteFrom("digifab_timelapse_frames").where("id", "=", id).execute();
      if (f) await removeIfUnused(db, files, orgId, f.file_id);
    } else if (key.startsWith("v:")) {
      const v = await db.selectFrom("digifab_timelapses").select(["video_file_id"]).where("id", "=", id).executeTakeFirst();
      await db.updateTable("digifab_timelapses").set({ video_file_id: null, video_bytes: 0, video_status: "expired" }).where("id", "=", id).execute();
      if (v?.video_file_id) await removeIfUnused(db, files, orgId, v.video_file_id);
    } else {
      const p = await db.selectFrom("digifab_print_posts").select(["photo_file_id"]).where("id", "=", id).executeTakeFirst();
      await db.updateTable("digifab_print_posts").set({ photo_file_id: null, photo_bytes: 0 }).where("id", "=", id).execute();
      if (p?.photo_file_id) await removeIfUnused(db, files, orgId, p.photo_file_id);
    }
  }
  // A timelapse with nothing left of it goes too.
  await db
    .deleteFrom("digifab_timelapses")
    .where("video_file_id", "is", null)
    .where("ended_at", "is not", null)
    .where("video_status", "in", ["expired", "failed", "none"])
    .where(sql<boolean>`not exists (select 1 from digifab_timelapse_frames f where f.timelapse_id = digifab_timelapses.id)`)
    .execute();
  return drop.length;
}
