// When a timelapse takes a picture, and what to throw away. Pure: no clock, no
// database, no files, so the rules are read and tested on their own.
//
// The rules (CobblrHQ/core#9911): one picture per new layer, never closer than
// MIN_GAP_MS, and never further apart than MAX_GAP_MS even inside a long layer;
// on the last layer, one every LAST_LAYER_GAP_MS, because many printers park the
// bed out of the camera's view right after it and that is the last look at the
// whole part. The print itself is never touched: no G-code, no head parking.
import type { PrinterMoment } from "./moment.js";

export const MIN_GAP_MS = 15_000;
export const MAX_GAP_MS = 60_000;
export const LAST_LAYER_GAP_MS = 5_000;

export interface LastKept {
  at: Date;
  layer: number | null;
}

/** The layer is the last one when the printer says how many there are and it is on that one. */
export function onLastLayer(m: Pick<PrinterMoment, "layer" | "totalLayers">): boolean {
  return m.layer != null && m.totalLayers != null && m.totalLayers > 0 && m.layer >= m.totalLayers;
}

/** Only a running print is photographed: a paused one holds still, an idle one has no print. */
export function isRunning(state: string): boolean {
  return state === "printing";
}

/** Should this moment be kept as a picture? */
export function dueNow(m: PrinterMoment, last: LastKept | null, now: Date): boolean {
  if (!isRunning(m.state)) return false;
  if (!last) return true; // the first look at a print
  const gap = now.getTime() - last.at.getTime();
  if (onLastLayer(m)) return gap >= LAST_LAYER_GAP_MS;
  if (gap >= MAX_GAP_MS) return true;
  const newLayer = m.layer != null && m.layer !== last.layer;
  return newLayer && gap >= MIN_GAP_MS;
}

/** The longest the feed may wait before asking again: the last layer is watched closely. */
export function maxWaitFor(m: PrinterMoment): number {
  return onLastLayer(m) ? LAST_LAYER_GAP_MS : MIN_GAP_MS;
}

// ── what to keep, what to drop ───────────────────────────────────────────────
export interface KeptThing {
  id: string;
  /** A single picture goes first; a video outlives the pictures it was made from. */
  kind: "picture" | "video";
  bytes: number;
  at: Date;
  /** A picture the print is still being made from (or whose video is not built) is never dropped for age or room. */
  inUse: boolean;
}
export interface Limits {
  maxBytes: number;
  pictureDays: number;
  videoDays: number;
}

/** Which things to remove: pictures past their age, then pictures oldest first until the
 *  total fits, and only then videos, oldest first, again past their own (longer) age or
 *  while still over. A thing in use stays whatever happens. */
export function planPrune(things: KeptThing[], limits: Limits, now: Date): string[] {
  const drop = new Set<string>();
  const day = 86_400_000;
  const old = (t: KeptThing, days: number) => now.getTime() - t.at.getTime() > days * day;
  for (const t of things) {
    if (t.inUse) continue;
    if (t.kind === "picture" && old(t, limits.pictureDays)) drop.add(t.id);
    if (t.kind === "video" && old(t, limits.videoDays)) drop.add(t.id);
  }
  let total = things.filter((t) => !drop.has(t.id)).reduce((a, t) => a + t.bytes, 0);
  const byAge = (a: KeptThing, b: KeptThing) => a.at.getTime() - b.at.getTime();
  for (const kind of ["picture", "video"] as const) {
    for (const t of things.filter((x) => x.kind === kind && !x.inUse && !drop.has(x.id)).sort(byAge)) {
      if (total <= limits.maxBytes) break;
      drop.add(t.id);
      total -= t.bytes;
    }
  }
  return [...drop];
}
