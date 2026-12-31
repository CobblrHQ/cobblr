// "Watching" is a claim about pictures, not a switch (#10065: a card said it watched a printer that was off and
// had never given one). The watch's label says so only while pictures of this print are arriving; otherwise it
// says what is missing. `watching` stays what it was, the switch, which is what the Switch off button reads.
import type { DeviceClass } from "./state.js";

/** The slowest look anybody can set is 600 seconds; a picture older than this is not being watched by. */
export const PICTURE_IS_FRESH_MS = 11 * 60_000;

interface WatchSaid {
  watching: boolean;
  why: string;
  label: string;
  detector?: { label: string };
  last_picture_at?: Date | string | null;
  /** Why no picture, when the camera code knows (never taken one). */
  picture?: { state: string; why?: string };
}

export interface PrinterNow {
  klass: DeviceClass;
  outOfContact: boolean;
  /** When the print on the printer now began, when it is known. */
  printStartedAt: Date | string | null;
}

export function watchAsSeen<T extends Record<string, unknown>>(fields: T, printer: PrinterNow, now = Date.now()): T {
  const watch = fields.camera_watch as WatchSaid | undefined;
  if (!watch || watch.why === "owned-by-detector") return fields;
  const taken = watch.last_picture_at ? new Date(watch.last_picture_at).getTime() : null;
  const since = printer.printStartedAt ? new Date(printer.printStartedAt).getTime() : null;
  const inPrint = !printer.outOfContact && (printer.klass === "printing" || printer.klass === "paused");
  const seeing = watch.watching && watch.why !== "outside-watcher" && inPrint && taken != null && since != null && taken >= since && taken <= now && now - taken < PICTURE_IS_FRESH_MS;
  const finding = fields.camera_finding as { note?: string } | undefined;
  const label = seeing ? `Watching (${watch.detector?.label ?? "for failures"})`
    : printer.outOfContact || printer.klass === "offline" || printer.klass === "unknown" ? "Not watching now: the printer cannot be reached"
    : !inPrint ? "Set to watch: pictures are taken while it prints"
    : taken != null && since != null && taken >= since && taken <= now ? `Not watching now: the last picture is ${Math.floor((now - taken) / 60_000)} minutes old`
    : `Not watching yet: ${watch.picture?.why || finding?.note || "no picture of this print has arrived"}`;
  const outside = fields.outside_watchers as Array<{ watching: boolean; label: string; why: string }> | undefined;
  if (!seeing && outside?.length && inPrint) {
    const active = outside.find(w => w.watching);
    return { ...fields, camera_watch: { ...watch, seeing: !!active, why: active ? "outside-watcher" : "outside-quiet", label: active ? `Watching (${active.label}, outside watcher)` : `Nobody is watching this print: ${outside[0]!.why}` } };
  }
  if (!watch.watching) return fields;
  return { ...fields, camera_watch: { ...watch, seeing, label } };
}
