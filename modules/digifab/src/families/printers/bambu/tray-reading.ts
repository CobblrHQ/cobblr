// What a Bambu printer says is in its trays: the external spool (`vt_tray`) and
// each AMS tray, from the live report, as Cobblr's numbered slots (the slots a
// spool is placed in on a printer's Loaded filament, loaded-spools.ts).
//
// Slots: an AMS tray is unit position * 4 + tray + 1 ("1".."4" for one AMS);
// the external spool is "1" on a printer with no AMS, and the slot after the
// last AMS tray on one that has it. A tray colour is a SETTING on the printer
// (a person or the RFID tag chose it), not a sensor reading, so a reading is
// what the printer was told, which is why a print's own file is checked too.

import { normalizeColour } from "@cobblr/platform-contract/colour";

export interface TrayReading {
  slot: string;
  /** The material token as the printer holds it ("PETG", "PLA"), upper case; null when the slot is empty. */
  type: string | null;
  /** "#RRGGBB", null when the tray names none. */
  color: string | null;
  /** Is anything in the tray? (The external holder keeps reporting the last filament SET on it with nothing there,
   *  so for it this is always null: its type is a setting, not a presence.) From the printer's presence bits, apart from the type: a spool can be in
   *  and not yet defined (no type set). Null when the printer does not say (the external holder has no sensor). */
  present: boolean | null;
  /** Where it came from: "ext" or "ams-<unit>-<tray>". */
  source: string;
}

export function hexColor(c: unknown): string | null {
  if (typeof c !== "string" || !/^[0-9a-fA-F]{6,8}$/.test(c)) return null;
  return `#${c.slice(0, 6).toUpperCase()}`;
}

/** Which trays hold something, by slot, from ams.tray_exist_bits (a hex number, one bit per tray: unit * 4 + tray).
 *  The one place that reads it. Empty when the report does not carry it. */
export function trayPresence(report: unknown): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const ams = (report as { ams?: { tray_exist_bits?: unknown; ams?: unknown } } | null | undefined)?.ams;
  const raw = ams?.tray_exist_bits;
  const bits = typeof raw === "string" && /^[0-9a-fA-F]+$/.test(raw) ? parseInt(raw, 16) : typeof raw === "number" ? raw : null;
  if (bits === null || !Number.isFinite(bits)) return out;
  const units = Array.isArray(ams?.ams) ? (ams!.ams as unknown[]).length : 0;
  for (let i = 0; i < units * 4; i++) out.set(String(i + 1), ((bits >> i) & 1) === 1);
  return out;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().toUpperCase() : null);

/** Every slot the report names, empty ones included (type null), slot order.
 *  A report with neither an `ams` nor a `vt_tray` says nothing: []. */
export function readTrays(report: unknown): TrayReading[] {
  if (!report || typeof report !== "object") return [];
  const p = report as Record<string, unknown>;
  const out: TrayReading[] = [];
  const presence = trayPresence(report);
  const amsRoot = p.ams as { ams?: unknown } | undefined;
  const units = Array.isArray(amsRoot?.ams) ? (amsRoot!.ams as Record<string, unknown>[]) : [];
  units.forEach((unit, position) => {
    const trays = Array.isArray(unit.tray) ? (unit.tray as Record<string, unknown>[]) : [];
    for (const t of trays) {
      const index = Number(t.id);
      if (!Number.isInteger(index) || index < 0 || index > 3) continue;
      const type = text(t.tray_type);
      const slot = String(position * 4 + index + 1);
      out.push({ slot, type, color: type ? hexColor(t.tray_color) : null, present: type ? true : (presence.get(slot) ?? null), source: `ams-${String(unit.id ?? position)}-${index}` });
    }
  });
  const vt = p.vt_tray as Record<string, unknown> | undefined;
  if (vt && typeof vt === "object") {
    const type = text(vt.tray_type);
    out.push({ slot: String(units.length * 4 + 1), type, color: type ? hexColor(vt.tray_color) : null, present: null, source: "ext" });
  }
  return out.sort((a, b) => Number(a.slot) - Number(b.slot));
}

/** The slot a print is feeding from right now (`ams.tray_now`: 254 is the
 *  external spool, 255 none, else unit*4 + tray). Null when it is not said. */
export function activeSlot(report: unknown): string | null {
  const p = report as { ams?: { ams?: unknown[]; tray_now?: unknown } } | null | undefined;
  const now = Number(p?.ams?.tray_now);
  if (!Number.isFinite(now) || now === 255) return null;
  const units = Array.isArray(p?.ams?.ams) ? (p!.ams!.ams as unknown[]).length : 0;
  return now === 254 ? String(units * 4 + 1) : String(now + 1);
}

/** Two colours are the same spool's when they are within a small step of each
 *  other: a tray's colour is Bambu's preset hex, a spool's is what a person
 *  typed, and neither is a measurement. Null on either side is no match. */
export function nearColor(a: string | null | undefined, b: string | null | undefined, within = 48): boolean {
  const x = rgb(a);
  const y = rgb(b);
  if (!x || !y) return false;
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) <= within;
}

function rgb(c: string | null | undefined): [number, number, number] | null {
  // A spool's colour may be a name a person typed ("Turquoise", "Sky blue"): it matches as the swatch it means.
  const m = /^#?([0-9a-f]{6})$/i.exec(normalizeColour(c) ?? (c ?? "").trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
