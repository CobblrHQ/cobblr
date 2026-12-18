// What the timelapse tests share: a real Postgres (pglite) with the migration applied, a file
// store that remembers whose each file is, a fake shared camera feed, and tiny valid JPEGs.
import { readFileSync } from "node:fs";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import "../db.js";
import { cameraTestDb } from "../../../fixtures/camera-db.js";
import { clearCameraReaders, feedTick, forgetCurrentPictures, registerCameraReader, type CameraReader, type FeedPorts } from "../camera/camera-feed.js";
import type { PrinterMoment } from "./moment.js";
import type { TimelapseFiles } from "./timelapse-store.js";

export async function workspaceDb(): Promise<{ db: Kysely<DigifabDB>; close: () => Promise<void> }> {
  const t = await cameraTestDb();
  await t.pg.exec(readFileSync(new URL("../../../../migrations/0102_print_timelapses.sql", import.meta.url), "utf8"));
  return { db: t.db, close: t.close };
}

/** A file store keyed by workspace, like the platform's: a file is only readable by the workspace that wrote it. */
export class FakeFiles implements TimelapseFiles {
  readonly store = new Map<string, Buffer>();
  private n = 0;
  async write(orgId: string, source: Uint8Array | { path: string; size: number }): Promise<string | null> {
    const id = `00000000-0000-4000-8000-${String(++this.n).padStart(12, "0")}`;
    this.store.set(`${orgId}/${id}`, "path" in source ? readFileSync(source.path) : Buffer.from(source));
    return id;
  }
  async read(orgId: string, fileId: string): Promise<Buffer | null> {
    return this.store.get(`${orgId}/${fileId}`) ?? null;
  }
  async remove(orgId: string, fileId: string): Promise<void> {
    this.store.delete(`${orgId}/${fileId}`);
  }
  has(orgId: string, fileId: string): boolean {
    return this.store.has(`${orgId}/${fileId}`);
  }
}
/** A file store that answers for ANY workspace: the worst case a missing check would meet. */
export class LeakyFiles extends FakeFiles {
  override async read(_orgId: string, fileId: string): Promise<Buffer | null> {
    for (const [k, v] of this.store) if (k.endsWith(`/${fileId}`)) return v;
    return null;
  }
}

/** The smallest bytes jpegSize() reads as a JPEG of this size. `seed` makes pictures differ. */
export function fakeJpeg(width: number, height: number, seed = 0): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([seed & 0xff, (seed >> 8) & 0xff, 0xff, 0xd9])]);
}

export function moment(over: Partial<PrinterMoment> = {}): PrinterMoment {
  return { printKey: "print-1", state: "printing", layer: 1, totalLayers: 100, bedC: 60, nozzleC: 215, light: true, title: "bracket", jobId: null, ...over };
}

/** The real camera feed's tick over a fake printer and a fake camera: it asks every registered reader, takes ONE
 *  picture when any is due, and hands that same picture to all of them. It counts camera grabs. */
export class FakeFeed {
  grabs = 0;
  /** Every picture the camera gave, in order: readers must be handed these very bytes. */
  taken: Buffer[] = [];
  private clock = new Date();
  private current: PrinterMoment = moment();
  private ports: FeedPorts;
  constructor(private db: Kysely<DigifabDB>, readers: CameraReader[], private orgId = "org-a", private connectionId = "conn-1", private deviceId = "p1") {
    clearCameraReaders();
    forgetCurrentPictures();
    for (const r of readers) registerCameraReader(r);
    this.ports = {
      readPrint: async () => ({ state: this.current.state, printing: this.current.state === "printing" || this.current.state === "paused", name: this.current.title, file: null, percent: null, layer: this.current.layer, totalLayers: this.current.totalLayers, remainingMin: null, nozzle: this.current.nozzleC, bed: this.current.bedC, light: this.current.light }),
      takePicture: async () => { const jpeg = fakeJpeg(32, 24, ++this.grabs); this.taken.push(jpeg); return jpeg; },
      cobblrJob: async () => (this.current.jobId ? { id: this.current.jobId } : null),
      now: () => this.clock,
    };
  }
  /** One look at this moment; the taken picture, or null when no reader wanted one. */
  async tick(m: PrinterMoment, at: Date): Promise<{ jpeg: Buffer; at: Date } | null> {
    this.current = m;
    this.clock = at;
    const before = this.grabs;
    await feedTick(this.db, this.orgId, this.connectionId, this.deviceId, this.ports);
    return this.grabs > before ? { jpeg: this.taken[this.taken.length - 1]!, at } : null;
  }
  /** The printer leaves printing: the feed tells every reader the print ended. */
  async end(state: "completed" | "failed" | "cancelled", at: Date): Promise<void> {
    this.current = moment({ ...this.current, state: state === "cancelled" ? "idle" : state });
    this.clock = at;
    await feedTick(this.db, this.orgId, this.connectionId, this.deviceId, this.ports);
  }
}
