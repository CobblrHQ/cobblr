// What the printer's firmware says it extruded (#9953): better than the slicer's
// figure, because it is what really went through the nozzle.
//
// Duet (RepRapFirmware) counts it as job.rawExtrusion (the old status answer's
// extrRaw: one figure per extruder); Klipper as print_stats.filament_used.
// Every poll of a job keeps the largest count it saw (the printer's counter
// starts again with the next job), and a job that ends draws its spools by that
// length through inventory's use-by-length, in place of the slicer's grams.

import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import type { Draw, MaterialPlan } from "../../core/printing.js";
import type { Loaded } from "./loaded-spools.js";

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const mm = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/** The extruded length per extruder (mm) in a manager's status answer, or null
 *  when it carries none. Klipper: one total. RRF: job.rawExtrusion (a total) or extrRaw (per extruder). */
export function extrusionFromStatus(raw: unknown): number[] | null {
  const r = rec(raw);
  const klipper = mm(rec(rec(rec(r.result).status).print_stats).filament_used);
  if (klipper) return [klipper];
  const total = mm(rec(r.job).rawExtrusion) ?? mm(rec(r.result).rawExtrusion) ?? mm(r.rawExtrusion);
  if (total) return [total];
  const per = Array.isArray(r.extrRaw) ? (r.extrRaw as unknown[]).map((v) => mm(v) ?? 0) : [];
  return per.some((v) => v > 0) ? per : null;
}

export const sumMm = (v: readonly number[] | null | undefined): number => (v ?? []).reduce((n, x) => n + (Number.isFinite(x) ? x : 0), 0);

export function storedExtrusion(raw: unknown): number[] | null {
  const v = typeof raw === "string" ? (() => { try { return JSON.parse(raw) as unknown; } catch { return null; } })() : raw;
  return Array.isArray(v) && v.some((x) => typeof x === "number" && x > 0) ? (v as number[]) : null;
}

/** Keep the largest count seen, on the job and in memory, so the plan made at its end sees it. */
export async function noteFirmwareExtrusion(db: Kysely<DigifabDB>, job: { id: string; firmware_extruded_mm?: unknown }, raw: unknown): Promise<void> {
  const now = extrusionFromStatus(raw);
  if (!now) return;
  const before = storedExtrusion(job.firmware_extruded_mm);
  if (before && sumMm(before) >= sumMm(now)) return;
  job.firmware_extruded_mm = now;
  await db.updateTable("digifab_jobs").set({ firmware_extruded_mm: JSON.stringify(now) }).where("id", "=", job.id).execute();
}

/** Grams a length of filament weighs, from the spool's own density (g/cm3) and diameter (mm); null when either is not known. */
export function gramsOfLength(lengthMm: number, density: number | null | undefined, diameterMm: number | null | undefined): number | null {
  if (!density || !diameterMm || density <= 0 || diameterMm <= 0 || !(lengthMm > 0)) return null;
  return Math.round(lengthMm * Math.PI * (diameterMm / 2) ** 2 * density) / 1000;
}

export interface SpoolPhysics { density: number | null; diameter: number | null }

/** The plan a job's firmware length makes: each extruder's length against the
 *  spool in its slot (one spool loaded and one count: that spool, whatever its
 *  slot). A spool whose density or diameter is unknown is drawn in the slicer's
 *  grams for its tool, as before. Null when the length cannot be attributed (a
 *  single total with several spools loaded, or nothing loaded). Pure. */
export function planByLength(
  loaded: readonly Loaded[],
  lengths: readonly number[],
  physics: (partId: string) => SpoolPhysics,
  slicerByTool: readonly number[] | null,
): MaterialPlan | null {
  const used = lengths.map((len, i) => ({ slot: String(i + 1), len })).filter((u) => u.len > 0);
  if (!used.length || !loaded.length) return null;
  const draws: Draw[] = [];
  const unfed: Array<{ slot: string; grams: number }> = [];
  const one = (partId: string, slot: string, len: number, tool: number) => {
    const p = physics(partId);
    const grams = gramsOfLength(len, p.density, p.diameter);
    const fallback = slicerByTool?.[tool] ?? 0;
    if (grams) draws.push({ part_id: partId, grams, slot, used_mm: len });
    else if (fallback > 0) draws.push({ part_id: partId, grams: fallback, slot });
  };
  if (loaded.length === 1 && used.length === 1) one(loaded[0]!.partId, loaded[0]!.slot, used[0]!.len, Number(used[0]!.slot) - 1);
  else if (used.length === 1 && lengths.length === 1) return null;
  else {
    for (const u of used) {
      const spool = loaded.find((l) => l.slot === u.slot);
      if (spool) one(spool.partId, spool.slot, u.len, Number(u.slot) - 1);
      else unfed.push({ slot: u.slot, grams: 0 });
    }
  }
  return draws.length ? { draws, unfed } : null;
}
