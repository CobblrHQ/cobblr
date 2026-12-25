// What a Bambu printer's report says, read the way recorded machines send it.
// Pure. The bridge's LAN driver reads it by the same rules (edge-bridge,
// src/drivers/bambu/protocol.ts).

type Block = Record<string, unknown>;
const isBlock = (v: unknown): v is Block => !!v && typeof v === "object" && !Array.isArray(v);

function mergeById(prev: unknown[], next: unknown[], join: (a: Block, b: Block) => Block): unknown[] {
  const out = [...prev];
  for (const item of next) {
    const at = isBlock(item) ? out.findIndex((o) => isBlock(o) && String(o.id) === String(item.id)) : -1;
    if (at < 0) out.push(item);
    else out[at] = join(out[at] as Block, item as Block);
  }
  return out;
}

/** A partial report names only what changed: AMS units and their slots are
 *  matched by id. A slot is replaced whole, because an emptied one arrives
 *  without its filament fields. */
function mergeAms(prev: Block, next: Block): Block {
  const out: Block = { ...prev, ...next };
  if (Array.isArray(prev.ams) && Array.isArray(next.ams)) {
    out.ams = mergeById(prev.ams, next.ams, (a, b) => ({
      ...a,
      ...b,
      ...(Array.isArray(a.tray) && Array.isArray(b.tray) ? { tray: mergeById(a.tray, b.tray, (_old, slot) => slot) } : {}),
    }));
  }
  const bits = typeof out.ams_exist_bits === "string" && /^[0-9a-f]+$/i.test(out.ams_exist_bits) ? parseInt(out.ams_exist_bits, 16) : null;
  if (bits !== null && Array.isArray(out.ams)) {
    out.ams = out.ams.filter((u) => !isBlock(u) || !(Number(u.id) < 16) || (bits >> Number(u.id)) & 1);
  }
  return out;
}

/** The status after one `print` message, or null when the message is not
 *  status: only `push_status` is. The printer also echoes every command on the
 *  report topic, and an echo of a start carries the new job's name beside
 *  nothing that is true of it yet. */
export function mergeReport(prev: Block | undefined, print: unknown): Block | null {
  if (!isBlock(print) || print.command !== "push_status") return null;
  const out: Block = { ...prev, ...print };
  if (isBlock(prev?.ams) && isBlock(print.ams)) out.ams = mergeAms(prev.ams, print.ams);
  return out;
}

/** `print_error` 0300_400C: somebody cancelled the print. */
export const CANCELLED_ERROR = 0x0300400c;

export const RUNNING_STATES: readonly string[] = ["RUNNING", "PREPARE", "SLICING", "PAUSE"];

/** Whether the report carries the HMS code of the lock (0500_0500_0001_0007):
 *  the printer's firmware refused a command from a program Bambu has not signed. */
export function lockRefused(print: Block | undefined): boolean {
  const hms = print?.hms;
  return Array.isArray(hms) && hms.some((h) => Number((h as Block | null)?.attr) === 0x05000500 && Number((h as Block | null)?.code) === 0x00010007);
}

export const LOCK_REFUSAL =
  "The printer refused this: its firmware only takes commands from Bambu's own apps unless Developer Mode (LAN only mode) is on. Nothing was done.";

/** Whether a report's subtask names this file, with or without the folder and
 *  the .gcode/.3mf ending. */
export function sameFile(subtask: unknown, file: string): boolean {
  const name = (value: string) => value.split("/").pop()!.replace(/(\.gcode)?\.3mf$|\.gcode$/i, "").toLowerCase();
  return typeof subtask === "string" && !!subtask && name(subtask) === name(file);
}

/** Models with no chamber sensor, by the serial number's first three characters:
 *  A1, A1 mini, P1P, P1S. They report `chamber_temper` all the same (always 5). */
const NO_CHAMBER_SENSOR = ["039", "030", "01S", "01P"];

export function hasNoChamberSensor(serial: string): boolean {
  return NO_CHAMBER_SENSOR.includes(serial.slice(0, 3).toUpperCase());
}

let sequence = Math.floor(Date.now() / 1000) % 1_000_000_000;
/** A `sequence_id` no other command of this process has. */
export const nextSequence = (): string => String(++sequence);
