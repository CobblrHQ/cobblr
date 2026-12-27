// What a slicer sent: which of the three print files it is, told by its name and
// held to its bytes, and what the file says it was sliced for (print from your
// slicer, #10068). Reads the file from disk in pieces; never holds it whole.
import { open } from "node:fs/promises";
import unzipper from "unzipper";
import { zipOnDisk } from "@cobblr/platform-contract/zip-on-disk";
import { PRINT_ENTRIES_MAX, readZipEntryCapped, UnpackedTooLarge, zipEntryCount } from "@cobblr/platform-contract/zip-capped";

export type SlicerFileKind = "gcode" | "bgcode" | "gcode.3mf";

/** The last part of a path, without control or reserved characters, its ending kept. */
export function cleanUploadName(raw: string): string {
  const last = raw.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = last.normalize("NFC").replace(/[\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  const ending = /(\.gcode\.3mf|\.bgcode|\.gcode)$/i.exec(clean)?.[0] ?? "";
  const stem = clean.slice(0, clean.length - ending.length).slice(0, 180).trim();
  return `${stem || "print"}${ending}`;
}

export function kindOfName(name: string): SlicerFileKind | null {
  if (/\.gcode\.3mf$/i.test(name)) return "gcode.3mf";
  if (/\.bgcode$/i.test(name)) return "bgcode";
  if (/\.gcode$/i.test(name)) return "gcode";
  return null;
}

/** What the file says about the printer it was sliced for. */
export interface SlicedFor { printer_model: string | null; nozzle_mm: number | null }
export type UploadCheck = { ok: true; sliced: SlicedFor } | { ok: false; reason: string };

const HEAD = 512 * 1024;

async function ends(path: string): Promise<{ head: Buffer; tail: Buffer }> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const head = Buffer.alloc(Math.min(size, HEAD));
    await fh.read(head, 0, head.length, 0);
    const tail = Buffer.alloc(size > HEAD ? Math.min(size - HEAD, HEAD) : 0);
    if (tail.length) await fh.read(tail, 0, tail.length, size - tail.length);
    return { head, tail };
  } finally {
    await fh.close();
  }
}

function fromText(text: string): SlicedFor {
  const model = /^(?:;\s*)?printer_model\s*=\s*([^\r\n]+)/m.exec(text)?.[1]?.trim() || null;
  const nozzle = Number(/^(?:;\s*)?nozzle_diameter\s*=\s*([\d.]+)/m.exec(text)?.[1]);
  return { printer_model: model?.slice(0, 120) ?? null, nozzle_mm: nozzle > 0 ? nozzle : null };
}

/** The slicer settings inside a 3MF are a few hundred kilobytes. */
const SETTINGS_MAX = 4 * 1024 * 1024;

async function readThreeMf(path: string, settingsMax: number): Promise<UploadCheck> {
  const zip = await zipOnDisk(path);
  try {
    const dir = await unzipper.Open.custom(zip.source);
    if (!dir.files.some((f) => /^metadata\/plate_\d+\.gcode$/i.test(f.path))) return { ok: false, reason: "This 3MF has no sliced plate in it. Slice it, then send the plate." };
    const settings = dir.files.find((f) => /^metadata\/project_settings\.config$/i.test(f.path));
    let sliced: SlicedFor = { printer_model: null, nozzle_mm: null };
    if (settings && settings.uncompressedSize <= settingsMax) {
      try {
        const s = JSON.parse((await readZipEntryCapped(settings, settingsMax)).toString("utf8")) as { printer_model?: unknown; nozzle_diameter?: unknown };
        const nozzle = Number(Array.isArray(s.nozzle_diameter) ? s.nozzle_diameter[0] : s.nozzle_diameter);
        sliced = { printer_model: typeof s.printer_model === "string" ? s.printer_model.slice(0, 120) : null, nozzle_mm: nozzle > 0 ? nozzle : null };
      } catch (e) {
        if (e instanceof UnpackedTooLarge) throw e;
        // Not JSON: the file says nothing about its printer.
      }
    }
    return { ok: true, sliced };
  } finally {
    await zip.close();
  }
}

/** Is the file what its name says it is? */
export async function checkUpload(path: string, kind: SlicerFileKind, settingsMax = SETTINGS_MAX, entriesMax = PRINT_ENTRIES_MAX): Promise<UploadCheck> {
  const { head, tail } = await ends(path);
  if (!head.length) return { ok: false, reason: "The file is empty." };
  const zip = head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const binary = head.subarray(0, 4).toString("latin1") === "GCDE";
  if (kind === "gcode.3mf") {
    if (!zip) return { ok: false, reason: "This file is named .gcode.3mf but is not a 3MF." };
    if ((await zipEntryCount(path)) > entriesMax) return { ok: false, reason: "This 3MF holds more files than a print does." };
    return readThreeMf(path, settingsMax).catch((e: unknown) => ({ ok: false as const, reason: e instanceof UnpackedTooLarge ? e.message : "This 3MF could not be read. It may be cut short: send it again." }));
  }
  if (kind === "bgcode") return binary ? { ok: true, sliced: fromText(head.toString("latin1")) } : { ok: false, reason: "This file is named .bgcode but is not binary G-code." };
  const text = head.toString("latin1");
  if (zip || binary || head.includes(0) || !text.split("\n").some((line) => /^\s*(?:;|[GMT]\d)/.test(line))) return { ok: false, reason: "This file is named .gcode but does not read as G-code." };
  return { ok: true, sliced: fromText(`${text}\n${tail.toString("latin1")}`) };
}
