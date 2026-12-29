// The timelapse as a reader of the shared camera feed: it asks for a picture when
// its own rules say one is due, keeps what it is handed, and closes the print when
// the feed says it ended. It opens no camera of its own and sends nothing to a
// printer (CobblrHQ/core#9911).
import { platform } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import "../db.js";
import type { CameraReader, FeedPrint, Picture } from "../camera/camera-feed.js";
import { currentPicture } from "../camera/camera-feed.js";
import { pictureOf, type PrinterMoment } from "./moment.js";
import { dueNow, isRunning, maxWaitFor, type LastKept } from "./timelapse-policy.js";
import { closeTimelapse, keepBedClearPicture, keepPicture, lastFrameOf, platformFiles, printerWantsTimelapse, pruneTimelapses, readSettings, type TimelapseFiles, type TimelapseSettings } from "./timelapse-store.js";
import { buildTimelapseVideo, VIDEO_QUEUE } from "./timelapse-video.js";

export interface ReaderDeps {
  db(orgId: string): Promise<Kysely<DigifabDB>>;
  files: TimelapseFiles;
  /** Ask for the video to be built; the real one queues it. */
  queueVideo(orgId: string, timelapseId: string): Promise<void>;
  release?(orgId: string): Promise<void>;
}

const SETTINGS_TTL_MS = 30_000;

const momentOfPrint = (print: FeedPrint, printKey: string | null): PrinterMoment => ({
  printKey, state: print.state ?? "idle", layer: print.layer, totalLayers: print.totalLayers, bedC: print.bed, nozzleC: print.nozzle, light: print.light ?? null, title: print.name, jobId: null,
});

/** The timelapse as a reader of the camera feed (CameraReader): the feed asks how often it wants a picture, hands it one, and says when the print ended. */
export class TimelapseReader implements CameraReader {
  readonly id = "timelapse";
  private last = new Map<string, LastKept & { printKey: string }>();
  private settings = new Map<string, { at: number; value: TimelapseSettings }>();

  constructor(private deps: ReaderDeps) {}

  private async settingsOf(orgId: string, db: Kysely<DigifabDB>): Promise<TimelapseSettings> {
    const hit = this.settings.get(orgId);
    if (hit && Date.now() - hit.at < SETTINGS_TTL_MS) return hit.value;
    const value = await readSettings(db);
    this.settings.set(orgId, { at: Date.now(), value });
    return value;
  }

  private async lastOf(db: Kysely<DigifabDB>, connectionId: string, serial: string, printKey: string): Promise<LastKept | null> {
    const key = `${connectionId}:${serial}`;
    const hit = this.last.get(key);
    if (hit && hit.printKey === printKey) return hit;
    const f = await lastFrameOf(db, connectionId, serial, printKey);
    if (f) this.last.set(key, f);
    return f;
  }

  /** Seconds between looks: every 5 s on the last layer, else every 15 s (a picture is kept only on a new layer or a minute on). Null when this printer is not photographed. */
  async wantsEvery(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string, print?: FeedPrint): Promise<number | null> {
    if (!(await printerWantsTimelapse(db, connId, deviceId, await this.settingsOf(orgId, db)))) return null;
    return print ? maxWaitFor(momentOfPrint(print, null)) / 1000 : 15;
  }

  async accept(db: Kysely<DigifabDB>, picture: Picture): Promise<void> {
    const p = pictureOf(picture);
    const m = p.moment;
    if (!isRunning(m.state) || !m.printKey) return;
    if (!(await printerWantsTimelapse(db, p.connectionId, p.deviceId, await this.settingsOf(p.orgId, db)))) return;
    // A picture taken for another reader is kept only when this one's own rules want it.
    if (!dueNow(m, await this.lastOf(db, p.connectionId, p.deviceId, m.printKey), p.at)) return;
    if (await keepPicture(db, this.deps.files, p)) this.last.set(`${p.connectionId}:${p.deviceId}`, { printKey: m.printKey, at: p.at, layer: m.layer });
  }

  async stateChanged(db: Kysely<DigifabDB>, change: { orgId: string; connId: string; deviceId: string; prev: string | null; print: FeedPrint; printKey: string | null; at?: Date }): Promise<void> {
    if (change.prev !== "printing" || change.print.printing || !change.printKey) return;
    const word = change.print.state;
    const state = word === "completed" ? "completed" : word === "failed" ? "failed" : "cancelled";
    const id = await closeTimelapse(db, change.connId, change.deviceId, change.printKey, state, change.at ?? new Date());
    this.last.delete(`${change.connId}:${change.deviceId}`);
    if (id) await this.deps.queueVideo(change.orgId, id);
  }

  /** A person's bed-clear tap: keep the feed's current picture of the printer with who said so. */
  async saveBedClear(orgId: string, connectionId: string, deviceId: string, who: { name: string; userId: string | null }): Promise<boolean> {
    const jpeg = currentPicture(connectionId, deviceId);
    if (!jpeg) return false;
    const db = await this.deps.db(orgId);
    try {
      if (!(await printerWantsTimelapse(db, connectionId, deviceId, await this.settingsOf(orgId, db)))) return false;
      const moment: PrinterMoment = { printKey: null, state: "idle", layer: null, totalLayers: null, bedC: null, nozzleC: null, light: null, title: null, jobId: null };
      return await keepBedClearPicture(db, this.deps.files, { orgId, connectionId, deviceId, at: new Date(), jpeg, moment }, who);
    } finally {
      await this.deps.release?.(orgId);
    }
  }
}

let reader: TimelapseReader | null = null;
export function timelapseReader(): TimelapseReader | null {
  return reader;
}
/** The reader as the feed registers it (after registerTimelapse has built it). */
export function timelapseReaderForFeed(): CameraReader {
  if (!reader) registerTimelapse();
  return reader!;
}

const STALE_PRINT_MS = 15 * 60_000;

/** Register the reader, the video worker and the sweep that closes lost prints, builds missed videos and keeps the limits. */
export function registerTimelapse(): void {
  if (reader) return;
  const tenantDb = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
  const files = platformFiles();
  reader = new TimelapseReader({
    db: tenantDb,
    files,
    release: (orgId) => platform().tenants.releaseIdleDb(orgId),
    queueVideo: async (orgId, timelapseId) => {
      await platform().queue.enqueue({ orgId, queue: VIDEO_QUEUE, payload: { timelapseId }, idempotencyKey: `video:${timelapseId}` });
    },
  });

  platform().queue.registerWorker(VIDEO_QUEUE, async (job) => {
    const timelapseId = String((job.payload ?? {}).timelapseId ?? "");
    if (!timelapseId) return;
    const db = await tenantDb(job.orgId);
    try {
      await buildTimelapseVideo(db, files, job.orgId, timelapseId);
    } finally {
      await platform().tenants.releaseIdleDb(job.orgId);
    }
  });

  // SAYS-WHY: Maintains the saved camera recording; print rules and message delivery record their decisions separately.
  platform().sweeps.register(
    narrowSweep(
      {
        name: "digifab.timelapse-keep",
        module: "digifab",
        everyMs: 10 * 60_000,
        firstAfterMs: 2 * 60_000,
        visit: async ({ orgId, db }) => {
          const tdb = db as Kysely<DigifabDB>;
          const stale = await tdb
            .selectFrom("digifab_timelapses")
            .select(["id", "connection_id", "serial", "print_key"])
            .where("ended_at", "is", null)
            .where("started_at", "<", new Date(Date.now() - STALE_PRINT_MS))
            // list-cap-ok: a sweep pass takes at most this many; the rest wait for the next round
            .limit(50)
            .execute();
          for (const t of stale) {
            const last = await tdb.selectFrom("digifab_timelapse_frames").select("taken_at").where("timelapse_id", "=", t.id).orderBy("taken_at", "desc").limit(1).executeTakeFirst();
            if (last && Date.now() - new Date(last.taken_at).getTime() < STALE_PRINT_MS) continue; // still being added to
            const closed = await closeTimelapse(tdb, t.connection_id, t.serial, t.print_key, "ended", last ? new Date(last.taken_at) : new Date());
            if (closed) await buildTimelapseVideo(tdb, files, orgId, closed);
          }
          const queued = await tdb
            .selectFrom("digifab_timelapses")
            .select("id")
            .where("video_status", "in", ["queued", "building"])
            .where("ended_at", "<", new Date(Date.now() - STALE_PRINT_MS))
            // list-cap-ok: a sweep pass takes at most this many; the rest wait for the next round
            .limit(20)
            .execute();
          for (const t of queued) await buildTimelapseVideo(tdb, files, orgId, t.id);
          await pruneTimelapses(tdb, files, orgId);
        },
      },
      async ({ db }) => !!(await (db as Kysely<DigifabDB>).selectFrom("digifab_timelapses").select("id").limit(1).executeTakeFirst()),
    ),
  );
}
