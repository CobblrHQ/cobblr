// Reading timelapses: what the page, the API and the assistant all show.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import "../db.js";

export interface TimelapseSummary {
  id: string;
  connection_id: string;
  device_id: string;
  title: string | null;
  job_id: string | null;
  started_at: string;
  ended_at: string | null;
  end_state: string | null;
  pictures: number;
  total_layers: number | null;
  video: "ready" | "building" | "none" | "failed" | "expired";
  video_bytes: number;
  has_thumb: boolean;
}

export interface TimelapseFrameInfo {
  id: string;
  kind: "layer" | "bed-clear";
  taken_at: string;
  layer: number | null;
  total_layers: number | null;
  state: string | null;
  bed_c: number | null;
  nozzle_c: number | null;
  light: boolean | null;
  /** How it was said, in words: "tapped Bed is clear". Never proof; a person's word. */
  confirmed_by: string | null;
  /** Who said it (a user id; the page names them from the members). */
  confirmed_by_user: string | null;
}

function videoState(status: string, hasFile: boolean): TimelapseSummary["video"] {
  if (hasFile) return "ready";
  if (status === "queued" || status === "building") return "building";
  if (status === "failed" || status === "expired") return status;
  return "none";
}

const COLS = ["id", "connection_id", "serial", "title", "job_id", "started_at", "ended_at", "end_state", "frame_count", "total_layers", "video_file_id", "video_status", "video_bytes", "thumb_frame_id"] as const;
type Row = { id: string; connection_id: string; serial: string; title: string | null; job_id: string | null; started_at: Date; ended_at: Date | null; end_state: string | null; frame_count: number; total_layers: number | null; video_file_id: string | null; video_status: string; video_bytes: string | number; thumb_frame_id: string | null };

function summary(r: Row): TimelapseSummary {
  return {
    id: r.id, connection_id: r.connection_id, device_id: r.serial, title: r.title, job_id: r.job_id,
    started_at: new Date(r.started_at).toISOString(), ended_at: r.ended_at ? new Date(r.ended_at).toISOString() : null, end_state: r.end_state,
    pictures: Number(r.frame_count), total_layers: r.total_layers, video: videoState(r.video_status, r.video_file_id != null),
    video_bytes: Number(r.video_bytes), has_thumb: r.thumb_frame_id != null,
  };
}

export async function listTimelapses(db: Kysely<DigifabDB>, opts: { connectionId?: string; deviceId?: string; limit?: number } = {}): Promise<TimelapseSummary[]> {
  let q = db.selectFrom("digifab_timelapses").select(COLS).orderBy("started_at", "desc").limit(Math.min(200, Math.max(1, opts.limit ?? 50)));
  if (opts.connectionId) q = q.where("connection_id", "=", opts.connectionId);
  if (opts.deviceId) q = q.where("serial", "=", opts.deviceId);
  return (await q.execute()).map((r) => summary(r as Row));
}

export async function getTimelapse(db: Kysely<DigifabDB>, id: string): Promise<(TimelapseSummary & { frames: TimelapseFrameInfo[] }) | null> {
  const r = await db.selectFrom("digifab_timelapses").select(COLS).where("id", "=", id).executeTakeFirst();
  if (!r) return null;
  const frames = await db
    .selectFrom("digifab_timelapse_frames")
    .select(["id", "kind", "taken_at", "layer", "total_layers", "state", "bed_c", "nozzle_c", "light", "confirmed_by", "confirmed_by_user"])
    .where("timelapse_id", "=", id)
    .orderBy("taken_at", "asc")
    // list-cap-ok: one print's pictures, a few thousand at most, are what the player steps through
    .execute();
  return { ...summary(r as Row), frames: frames.map((f) => ({ ...f, kind: f.kind as "layer" | "bed-clear", taken_at: new Date(f.taken_at).toISOString() })) };
}

/** The timelapse that belongs to one history entry: the job it was made for, else the print the same
 *  printer finished at that moment (a print Cobblr did not start has no job). */
export function pickTimelapse(item: { id: string; connection_id?: string | null; device_id?: string | null; at: string }, all: TimelapseSummary[]): TimelapseSummary | null {
  const byJob = all.find((t) => t.job_id === item.id);
  if (byJob) return byJob;
  if (!item.connection_id || !item.device_id) return null;
  const at = new Date(item.at).getTime();
  let best: TimelapseSummary | null = null;
  let bestGap = 10 * 60_000;
  for (const t of all) {
    if (t.job_id || t.connection_id !== item.connection_id || t.device_id !== item.device_id || !t.ended_at) continue;
    const gap = Math.abs(new Date(t.ended_at).getTime() - at);
    if (gap <= bestGap) { best = t; bestGap = gap; }
  }
  return best;
}

/** The timelapses for a page of history, in one query. */
export async function timelapsesAmong(db: Kysely<DigifabDB>, items: Array<{ id: string; connection_id?: string | null; device_id?: string | null; at: string }>): Promise<Map<string, TimelapseSummary>> {
  const out = new Map<string, TimelapseSummary>();
  if (!items.length) return out;
  const oldest = Math.min(...items.map((i) => new Date(i.at).getTime())) - 86_400_000;
  const rows = await db
    .selectFrom("digifab_timelapses")
    .select(COLS)
    .where("started_at", ">", new Date(oldest - 30 * 86_400_000))
    .orderBy("started_at", "desc")
    // list-cap-ok: a page of history is 50 prints; their timelapses are looked up among the same window
    .limit(500)
    .execute();
  const all = rows.map((r) => summary(r as Row));
  for (const i of items) {
    const t = pickTimelapse(i, all);
    if (t) out.set(i.id, t);
  }
  return out;
}

export async function storageUsed(db: Kysely<DigifabDB>): Promise<{ bytes: number; pictures: number; videos: number }> {
  const f = await db.selectFrom("digifab_timelapse_frames").select((eb) => [eb.fn.count<string>("id").as("n"), eb.fn.sum<string>("bytes").as("b")]).executeTakeFirst();
  const v = await db.selectFrom("digifab_timelapses").select((eb) => [eb.fn.count<string>("id").as("n"), eb.fn.sum<string>("video_bytes").as("b")]).where("video_file_id", "is not", null).executeTakeFirst();
  return { bytes: Number(f?.b ?? 0) + Number(v?.b ?? 0), pictures: Number(f?.n ?? 0), videos: Number(v?.n ?? 0) };
}

/** One picture's bytes, asked for through THIS workspace's own rows: an id this workspace does not hold
 *  reads nothing, whatever the file store would say about it. */
export async function readFrameBytes(db: Kysely<DigifabDB>, files: { read(orgId: string, fileId: string): Promise<Buffer | null> }, orgId: string, timelapseId: string, frameId: string): Promise<Buffer | null> {
  const f = await db.selectFrom("digifab_timelapse_frames").select("file_id").where("id", "=", frameId).where("timelapse_id", "=", timelapseId).executeTakeFirst();
  return f ? files.read(orgId, f.file_id) : null;
}

/** The thumbnail's bytes, and the video's, the same way. */
export async function readThumbBytes(db: Kysely<DigifabDB>, files: { read(orgId: string, fileId: string): Promise<Buffer | null> }, orgId: string, timelapseId: string): Promise<Buffer | null> {
  const t = await db.selectFrom("digifab_timelapses as t").innerJoin("digifab_timelapse_frames as f", "f.id", "t.thumb_frame_id").select("f.file_id").where("t.id", "=", timelapseId).executeTakeFirst();
  return t ? files.read(orgId, t.file_id) : null;
}
export async function readVideoBytes(db: Kysely<DigifabDB>, files: { read(orgId: string, fileId: string): Promise<Buffer | null> }, orgId: string, timelapseId: string): Promise<{ bytes: Buffer; startedAt: Date } | null> {
  const t = await db.selectFrom("digifab_timelapses").select(["video_file_id", "started_at"]).where("id", "=", timelapseId).executeTakeFirst();
  const bytes = t?.video_file_id ? await files.read(orgId, t.video_file_id) : null;
  return t && bytes ? { bytes, startedAt: new Date(t.started_at) } : null;
}
