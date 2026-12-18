// Making the video at the end of a print. The AVI is written into a private
// temporary directory the process made itself, one picture at a time, then handed
// to the file store from disk. No command is run and no path is built from a name
// that came from outside: the only names here are ones this code generates.
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import "../db.js";
import { fpsFor, jpegSize, writeMjpegAvi } from "./mjpeg-avi.js";
import type { TimelapseFiles } from "./timelapse-store.js";

export const VIDEO_QUEUE = "digifab.timelapse-video";

/** Build (or rebuild) one timelapse's video from its kept layer pictures. Idempotent: a built video is left alone. */
export async function buildTimelapseVideo(db: Kysely<DigifabDB>, files: TimelapseFiles, orgId: string, timelapseId: string): Promise<"built" | "already" | "no-pictures" | "failed"> {
  const t = await db.selectFrom("digifab_timelapses").select(["id", "video_file_id", "video_status", "title", "started_at"]).where("id", "=", timelapseId).executeTakeFirst();
  if (!t) return "failed";
  if (t.video_file_id) return "already";
  const frames = await db
    .selectFrom("digifab_timelapse_frames")
    .select(["file_id"])
    .where("timelapse_id", "=", timelapseId)
    .where("kind", "=", "layer")
    .orderBy("taken_at", "asc")
    .execute();
  if (frames.length === 0) {
    await db.updateTable("digifab_timelapses").set({ video_status: "none" }).where("id", "=", timelapseId).execute();
    return "no-pictures";
  }
  await db.updateTable("digifab_timelapses").set({ video_status: "building", video_error: null }).where("id", "=", timelapseId).execute();
  const dir = await mkdtemp(join(tmpdir(), "cobblr-timelapse-"));
  try {
    // The first picture that reads says how big the video is.
    let size: { width: number; height: number } | null = null;
    for (const f of frames) {
      const b = await files.read(orgId, f.file_id);
      size = b ? jpegSize(b) : null;
      if (size) break;
    }
    if (!size) throw new Error("none of the pictures could be read");
    const dims = size;
    const path = join(dir, "timelapse.avi");
    async function* pictures(): AsyncGenerator<Buffer> {
      for (const f of frames) {
        const b = await files.read(orgId, f.file_id).catch(() => null);
        if (b) yield b;
      }
    }
    const written = await writeMjpegAvi(path, pictures(), { fps: fpsFor(frames.length), width: dims.width, height: dims.height });
    if (written.frames === 0) throw new Error("no picture could be added to the video");
    const bytes = (await stat(path)).size;
    const day = new Date(t.started_at).toISOString().slice(0, 10);
    const fileId = await files.write(orgId, { path, size: bytes }, { filename: `timelapse-${day}.avi`, mimeType: "video/x-msvideo" }, "Timelapses");
    if (!fileId) throw new Error("the file store would not take the video");
    await db.updateTable("digifab_timelapses").set({ video_file_id: fileId, video_bytes: bytes, video_frames: written.frames, video_status: "ready" }).where("id", "=", timelapseId).execute();
    return "built";
  } catch (e) {
    await db.updateTable("digifab_timelapses").set({ video_status: "failed", video_error: (e as Error).message.slice(0, 300) }).where("id", "=", timelapseId).execute();
    return "failed";
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
