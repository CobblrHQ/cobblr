// One shared picture-taker per printer: "the camera feed" (#9891).
//
// It runs while the printer prints, whoever started the print (the app, a slicer, the printer's own
// screen, Cobblr), takes ONE picture and hands it to every reader that is due. A reader is whatever wants
// pictures: the failure watch, the print-update rules, and next the timelapse (#9911). A reader says how
// often it wants one (`wantsEvery`); the feed looks as often as the shortest asks and gives each reader
// its own pace. There is one camera connection per printer, never one per reader.
//
//   WHO STARTS IT  ensureCameraFeed: the poll of a Cobblr job that is printing, the Bambu pump when its
//                  telemetry says printing, and the camera sweep, which sees any printer print.
//   WHEN IT STOPS  the printer stops printing (after one last look, so a finish is seen), or no reader wants
//                  a picture. The sweep starts it again when one does.
//   HOW READERS    registerCameraReader({ id, wantsEvery, accept, stateChanged? }); ./readers.ts has the first two
//                  (the failure watch and the print-update rules); the timelapse (#9911) is the third, in ../timelapse/.
import { randomUUID } from "node:crypto";
import type { Kysely, Updateable } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { DigifabCameraFeedTable, DigifabDB } from "../../../db.js";
import { saveLastPicture } from "./last-picture.js";

export const CAMERA_FEED_QUEUE = "digifab.camera-feed";
/** Never look more often than this, whatever a reader asks. */
export const MIN_LOOK_SEC = 5;
/** A loop is alive until its next look plus this grace. */
const GRACE_MS = 60_000;
/** A picture older than this is no longer "the current picture" for a reader that asks for it. */
const CURRENT_MS = 90_000;

/** What the printer is doing, as far as any reader needs to know. */
export interface FeedPrint {
  state: string | null;
  printing: boolean;
  name: string | null;
  file: string | null;
  percent: number | null;
  layer: number | null;
  totalLayers: number | null;
  remainingMin: number | null;
  nozzle: number | null;
  bed: number | null;
  /** The chamber light, when the source says (none does yet: the timelapse keeps it when one does). */
  light?: boolean | null;
}

export interface Picture {
  orgId: string;
  connId: string;
  deviceId: string;
  jpeg: Buffer;
  takenAt: Date;
  print: FeedPrint;
  /** Identifies the print being watched; the same until a new print starts. */
  printKey: string;
  /** The Cobblr job printing on this printer, when Cobblr started it. */
  cobblrJobId: string | null;
}

export interface CameraReader {
  id: string;
  /** Seconds between pictures this reader wants for this printer, or null when it wants none now. */
  wantsEvery(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string, print?: FeedPrint): Promise<number | null>;
  /** One picture. Must not throw for the feed's sake: a reader failing never stops the others. */
  accept(db: Kysely<DigifabDB>, picture: Picture): Promise<void>;
  /** The printer's state changed (printing to completed, and so on), with or without a picture. */
  stateChanged?(db: Kysely<DigifabDB>, change: { orgId: string; connId: string; deviceId: string; prev: string | null; print: FeedPrint; printKey: string | null; at?: Date }): Promise<void>;
  /** Durable readers run before the baseline advances, including on unchanged readings to drain pending work. */
  stateObserved?(db: Kysely<DigifabDB>, change: { orgId: string; connId: string; deviceId: string; prev: string | null; print: FeedPrint; printKey: string | null; at?: Date }): Promise<void>;
}

const readers = new Map<string, CameraReader>();
export function registerCameraReader(reader: CameraReader): void {
  readers.set(reader.id, reader);
}
export function cameraReaders(): CameraReader[] {
  return [...readers.values()];
}
/** Test only: forget every reader. */
export function clearCameraReaders(): void {
  readers.clear();
}

/** The things the feed asks of the world; production wiring is in ./feed-wiring.ts. */
export interface FeedPorts {
  /** What the printer is doing now, or null when it cannot be told. */
  readPrint(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<FeedPrint | null>;
  /** One picture from the printer's camera, or null. The only place a camera is asked. */
  takePicture(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<Buffer | null>;
  /** The Cobblr job printing here, if there is one. */
  cobblrJob(db: Kysely<DigifabDB>, connId: string, deviceId: string): Promise<{ id: string } | null>;
  now(): Date;
}

// ── the current picture ──────────────────────────────────────────────────────
const current = new Map<string, { jpeg: Buffer; at: number; print?: FeedPrint; printKey?: string }>();
const refKey = (connId: string, deviceId: string) => `${connId}:${deviceId}`;

/** The picture the feed took last, if it is recent. A reader that wants "a picture now" (a rule that fires,
 *  a detector asked to read) takes this before it would open the camera itself. */
export function currentPicture(connId: string, deviceId: string, maxAgeMs = CURRENT_MS): Buffer | null {
  const c = current.get(refKey(connId, deviceId));
  return c && Date.now() - c.at <= maxAgeMs ? c.jpeg : null;
}
/** The last picture the feed kept for a printer, however old, with when it was taken. */
export function lastKeptPicture(connId: string, deviceId: string): { jpeg: Buffer; at: Date; print?: FeedPrint; printKey?: string } | null {
  const c = current.get(refKey(connId, deviceId));
  return c ? { ...c, at: new Date(c.at) } : null;
}
/** A picture a reader took itself (a rule's fresh one) is the current picture too, so the bell and the next reader use the same one. */
export function rememberPicture(connId: string, deviceId: string, jpeg: Buffer): void {
  current.set(refKey(connId, deviceId), { jpeg, at: Date.now() });
}
export function forgetCurrentPictures(): void {
  current.clear();
}

const isPrinting = (p: FeedPrint | null) => !!p?.printing;

export interface FeedTick {
  /** Seconds until the next look, or null when the loop ends here. */
  next: number | null;
  /** The readers handed a picture on this look. */
  delivered: string[];
  took: boolean;
  ended: "not-printing" | "no-reader" | "no-state" | null;
}

/** One look. Pure of the queue: the loop worker and the tests both call it. */
export async function feedTick(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string, ports: FeedPorts): Promise<FeedTick> {
  const now = ports.now();
  const print = await ports.readPrint(db, orgId, connId, deviceId);
  const row = await db.selectFrom("digifab_camera_feed").selectAll().where("connection_id", "=", connId).where("device_id", "=", deviceId).executeTakeFirst();
  if (!print) return { next: null, delivered: [], took: false, ended: "no-state" };
  const wasPrinting = row?.last_state === "printing";
  const printing = isPrinting(print);
  const prevState = row?.last_state ?? null;
  const nextState = printing ? "printing" : (print.state ?? "idle");

  // A new print gets a new key; a print already being watched keeps its own.
  const printKey = printing ? (wasPrinting && row?.print_key ? row.print_key : randomUUID()) : (row?.print_key ?? null);

  for (const r of cameraReaders()) {
    await r.stateObserved?.(db, { orgId, connId, deviceId, prev: prevState, print, printKey, at: now });
  }

  if (prevState !== nextState) {
    for (const r of cameraReaders()) {
      await r.stateChanged?.(db, { orgId, connId, deviceId, prev: prevState, print, printKey, at: now }).catch((e) => console.warn(`[digifab] camera reader ${r.id} state change failed:`, (e as Error).message));
    }
  }

  if (!printing) {
    const last = current.get(refKey(connId, deviceId));
    if (wasPrinting && last) await saveLastPicture(db, connId, deviceId, { picture: last.jpeg, takenAt: new Date(last.at) }, true);
    await saveFeed(db, connId, deviceId, { print_key: wasPrinting ? printKey : (row?.print_key ?? null), last_state: nextState, watch_until: null, updated_at: now });
    return { next: null, delivered: [], took: false, ended: "not-printing" };
  }

  const wants = new Map<string, number>();
  for (const r of cameraReaders()) {
    const every = await r.wantsEvery(db, orgId, connId, deviceId, print).catch(() => null);
    if (every != null && every > 0) wants.set(r.id, Math.max(MIN_LOOK_SEC, every));
  }
  if (!wants.size) {
    await saveFeed(db, connId, deviceId, { print_key: printKey, last_state: nextState, watch_until: null, updated_at: now });
    return { next: null, delivered: [], took: false, ended: "no-reader" };
  }
  // Each reader is due on its own pace; the feed looks at the shortest.
  const delivered = (row?.delivered ?? {}) as Record<string, string>;
  const due = [...wants].filter(([id, every]) => !delivered[id] || now.getTime() - new Date(delivered[id]!).getTime() >= every * 1000 - 1000).map(([id]) => id);

  let took = false;
  const given: string[] = [];
  let pictures = row?.pictures ?? 0;
  if (due.length) {
    const jpeg = await ports.takePicture(db, orgId, connId, deviceId).catch(() => null);
    if (jpeg && jpeg.length) {
      took = true;
      pictures += 1;
      current.set(refKey(connId, deviceId), { jpeg, at: now.getTime(), print, printKey: printKey! });
      await saveLastPicture(db, connId, deviceId, { picture: jpeg, takenAt: now });
      const job = await ports.cobblrJob(db, connId, deviceId).catch(() => null);
      const picture: Picture = { orgId, connId, deviceId, jpeg, takenAt: now, print, printKey: printKey!, cobblrJobId: job?.id ?? null };
      for (const id of due) {
        try {
          await readers.get(id)!.accept(db, picture);
          given.push(id);
          delivered[id] = now.toISOString();
        } catch (e) {
          console.warn(`[digifab] camera reader ${id} failed on a picture:`, (e as Error).message);
        }
      }
    }
  }
  // What a reader has just seen can make it want the next one sooner (a picture that looks bad).
  for (const id of given) {
    const every = await readers.get(id)!.wantsEvery(db, orgId, connId, deviceId, print).catch(() => null);
    if (every != null && every > 0) wants.set(id, Math.max(MIN_LOOK_SEC, every));
  }
  const next = Math.min(...wants.values());

  await saveFeed(db, connId, deviceId, {
    print_key: printKey,
    last_state: nextState,
    watch_until: new Date(now.getTime() + next * 1000 + GRACE_MS),
    ...(took ? { last_picture_at: now, pictures } : {}),
    delivered: JSON.stringify(delivered) as never,
    updated_at: now,
  });
  return { next, delivered: given, took, ended: null };
}

async function saveFeed(db: Kysely<DigifabDB>, connId: string, deviceId: string, patch: Updateable<DigifabCameraFeedTable>): Promise<void> {
  await db
    .insertInto("digifab_camera_feed")
    .values({ connection_id: connId, device_id: deviceId, ...patch })
    .onConflict((oc) => oc.columns(["connection_id", "device_id"]).doUpdateSet(patch))
    .execute();
}

/** Start the printer's feed loop unless one is alive. Cheap and safe to call on every poll: the claim is one
 *  statement, so two processes starting at once start one loop. */
export async function ensureCameraFeed(db: Kysely<DigifabDB>, orgId: string, connId: string, deviceId: string): Promise<boolean> {
  const now = new Date();
  const until = new Date(now.getTime() + GRACE_MS);
  const claimed = await db
    .insertInto("digifab_camera_feed")
    .values({ connection_id: connId, device_id: deviceId, watch_until: until })
    .onConflict((oc) =>
      oc
        .columns(["connection_id", "device_id"])
        .doUpdateSet({ watch_until: until, updated_at: now })
        .where((eb) => eb.or([eb("digifab_camera_feed.watch_until", "is", null), eb("digifab_camera_feed.watch_until", "<", now)])),
    )
    .returning("connection_id")
    .executeTakeFirst();
  if (!claimed) return false; // a loop is alive
  await platform().queue.enqueue({ orgId, queue: CAMERA_FEED_QUEUE, payload: { connId, deviceId }, runAt: new Date(Date.now() + 1000) });
  return true;
}

let registered = false;
/** The loop: one queue job per printer that re-enqueues itself while the printer prints. */
export function registerCameraFeed(portsFor: () => Promise<FeedPorts>): void {
  if (registered) return;
  registered = true;
  platform().queue.registerWorker(CAMERA_FEED_QUEUE, async (job) => {
    const { connId, deviceId } = (job.payload ?? {}) as { connId?: string; deviceId?: string };
    if (!connId || !deviceId) return;
    const db = (await platform().tenants.getDb(job.orgId)) as Kysely<DigifabDB>;
    try {
      const tick = await feedTick(db, job.orgId, connId, deviceId, await portsFor());
      if (tick.next != null) {
        await platform().queue.enqueue({ orgId: job.orgId, queue: CAMERA_FEED_QUEUE, payload: { connId, deviceId }, runAt: new Date(Date.now() + tick.next * 1000) });
      }
    } finally {
      await platform().tenants.releaseIdleDb(job.orgId);
    }
  });
}
