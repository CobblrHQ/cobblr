// What a downloaded 3MF says about itself, read where it lies: its title,
// designer and licence (the metadata a slicer or MakerWorld writes into the
// model part), the plate picture it carries as its cover, and, when it was
// sliced, the grams and filament type each plate asks for. Pure: bytes in,
// facts out, no I/O, no AI. A file that says nothing says nothing.

import { readZipEntry } from "./extract-thumbnail.js";
import { extractPlateMetadata } from "./extract-metadata.js";

export interface FilamentNeed {
  /** The extruder or AMS slot, 1 first. */
  slot: number;
  /** PLA, PETG, ABS ... as the slicer wrote it, upper-cased; "" when it did not say. */
  material: string;
  /** A hex colour the slicer wrote, or "". */
  color: string;
  grams: number;
}

export interface Model3mf {
  title: string | null;
  designer: string | null;
  license: string | null;
  description: string | null;
  /** The first plate's picture (PNG), when the file has one. */
  cover: Buffer | null;
  filaments: FilamentNeed[];
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
const decode = (s: string) => s.replace(/&(?:amp|lt|gt|quot|apos);/g, (m) => ENTITIES[m] ?? m).replace(/&#(\d+);/g, (_m, n: string) => (Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : "\uFFFD"));

/** One `<metadata name="Title">value</metadata>` of the model part, trimmed; null when absent or empty. */
function metaOf(xml: string, name: string): string | null {
  const opening = new RegExp(`<metadata\\s+name="${name}"[^<>]*>`, "i").exec(xml);
  if (!opening) return null;
  const from = opening.index + opening[0].length;
  // Search for the closing tag once: retrying from every opening tag is quadratic on a damaged file.
  const closing = /<\/metadata>/gi;
  closing.lastIndex = from;
  const end = closing.exec(xml);
  if (!end) return null;
  const v = decode(xml.slice(from, end.index).replace(/<!\[CDATA\[|\]\]>/g, "")).replace(/\s+/g, " ").trim();
  return v ? v.slice(0, 200) : null;
}

const PNG = /(?:^|\/)metadata\/plate_1\.png$/i;

export function readModel3mf(bytes: Buffer): Model3mf {
  const model = readZipEntry(bytes, (n) => /(?:^|\/)3D\/3dmodel\.model$/i.test(n))?.toString("utf8") ?? "";
  const sliced = extractPlateMetadata("model.3mf", bytes);
  const grams = sliced.filament_g_by_tool ?? [];
  const filaments: FilamentNeed[] = [];
  grams.forEach((g, i) => {
    if (g > 0) filaments.push({ slot: i + 1, material: sliced.material_by_tool?.[i] ?? "", color: sliced.color_by_tool?.[i] ?? "", grams: g });
  });
  return {
    title: metaOf(model, "Title"),
    designer: metaOf(model, "Designer"),
    license: metaOf(model, "License"),
    description: metaOf(model, "Description"),
    cover: readZipEntry(bytes, (n) => PNG.test(n)),
    filaments,
  };
}

/** One filament type in the stash, as the stash table says it. */
export interface StashType {
  id: string;
  name: string;
  material: string;
  /** A colour name or hex, as the person keeps it. */
  color: string;
  /** What is left across its spools, in grams. */
  grams_left: number;
}

export interface NeedAnswer {
  slot: number;
  material: string;
  color: string;
  grams: number;
  /** have: a type of the same material (and colour, when both say one) holds enough. short: it holds some but not enough. none: no such type. */
  status: "have" | "short" | "none";
  /** The best type, when there is one. */
  type: { id: string; name: string; grams_left: number } | null;
  /** How many more grams to get, when short or none. */
  short_by: number;
}

const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9#]+/g, "");
const isHex = (s: string) => /^#?[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(s.trim());

/** Whether two colours name the same thing: equal as words or as hex, and a colour either side leaves unsaid matches. */
export function sameFilamentColor(a: string, b: string): boolean {
  if (!a.trim() || !b.trim()) return true;
  if (isHex(a) && isHex(b)) return a.replace("#", "").slice(0, 6).toLowerCase() === b.replace("#", "").slice(0, 6).toLowerCase();
  if (isHex(a) || isHex(b)) return true;
  return norm(a) === norm(b);
}

/** What each filament a sliced file asks for finds in the stash: the type of the same material (and colour, when both name one) with the most left. Two slots of one material share one type's grams. */
export function matchNeeds(needs: readonly FilamentNeed[], stash: readonly StashType[]): NeedAnswer[] {
  const taken = new Map<string, number>();
  return needs.map((n) => {
    const same = stash.filter((t) => !n.material || norm(t.material) === norm(n.material));
    const exact = same.filter((t) => sameFilamentColor(n.color, t.color));
    const pool = exact.length ? exact : [];
    const best = [...pool].sort((a, b) => b.grams_left - a.grams_left)[0] ?? null;
    if (!best) return { slot: n.slot, material: n.material, color: n.color, grams: n.grams, status: "none" as const, type: null, short_by: n.grams };
    const left = best.grams_left - (taken.get(best.id) ?? 0);
    taken.set(best.id, (taken.get(best.id) ?? 0) + n.grams);
    const type = { id: best.id, name: best.name, grams_left: best.grams_left };
    return left >= n.grams
      ? { slot: n.slot, material: n.material, color: n.color, grams: n.grams, status: "have" as const, type, short_by: 0 }
      : { slot: n.slot, material: n.material, color: n.color, grams: n.grams, status: "short" as const, type, short_by: Math.round((n.grams - Math.max(0, left)) * 10) / 10 };
  });
}
