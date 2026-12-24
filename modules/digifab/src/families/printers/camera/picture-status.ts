// What a watched printer's picture is: the time it was taken, or, when none came, since when and why (#10043).
// `last_picture_at` alone read null for a printer said to be watched, which looks like a watch that works and is not.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";

export type PictureStatus =
  | { state: "taken"; at: string }
  | { state: "none"; since: string; why: string };

export interface PictureFacts {
  lastPictureAt: Date | null;
  /** When Cobblr first knew this printer (its camera row). */
  knownSince: Date;
  camera: { state: string; note: string | null } | null;
  feedSeen: boolean;
}

/** PURE. */
export function pictureStatus(f: PictureFacts): PictureStatus {
  if (f.lastPictureAt) return { state: "taken", at: f.lastPictureAt.toISOString() };
  const why = f.camera && f.camera.state !== "found"
    ? (f.camera.note || "its camera has not been found")
    : !f.feedSeen
      ? "no print has been seen running on it since the watch began, and a picture is taken only while it prints"
      : "its camera did not give a picture while it printed";
  return { state: "none", since: f.knownSince.toISOString(), why };
}

export async function readPictureStatus(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<PictureStatus> {
  const [cam, feed] = await Promise.all([
    db.selectFrom("digifab_printer_cameras").select(["state", "note", "created_at"]).where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst(),
    db.selectFrom("digifab_camera_feed").select(["last_picture_at", "updated_at"]).where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst(),
  ]);
  return pictureStatus({ lastPictureAt: feed?.last_picture_at ?? null, knownSince: cam?.created_at ?? feed?.updated_at ?? new Date(), camera: cam ? { state: cam.state, note: cam.note } : null, feedSeen: !!feed });
}
