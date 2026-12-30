import { nameColour } from "@cobblr/platform-contract/colour";
// Which spool did a person mean? A code on its label, the number written on it
// with a sharpie, a barcode, or a few words. Pure: the page's find route hands
// it the workspace's spools.
//
// A UPC names the PRODUCT, not the spool, so a barcode that matches several
// spools returns them all and the person is asked which, with what tells them
// apart (their number, what is left, when opened, where each is). A number
// written on a spool, or a Cobblr label, names exactly one.

import type { Candidate } from "./filament-follow.js";

export type SpoolMatch = { by: "number" | "barcode" | "words"; spools: Candidate[] };

const digits = (v: string) => v.replace(/\D/g, "");
/** UPC-A, EAN-13 and a printed "0" in front are one barcode. */
const bare = (v: string) => digits(v).replace(/^0+/, "");
const words = (v: string) => v.toLowerCase().split(/[^a-z0-9#]+/).filter(Boolean);

export function matchSpools(spools: readonly Candidate[], raw: string): SpoolMatch {
  const code = raw.trim();
  if (!code) return { by: "words", spools: [] };
  // A Cobblr label already resolved to the spool's own record id.
  const own = spools.filter((s) => s.id === code);
  if (own.length) return { by: "number", spools: own };
  // The number written on a spool: short, exactly one.
  if (/^#?\d{1,6}$/.test(code)) {
    const n = Number(code.replace("#", ""));
    const hit = spools.filter((s) => s.assetId === n);
    if (hit.length) return { by: "number", spools: hit };
  }
  // A barcode: 8 digits or more.
  if (digits(code).length >= 8 && digits(code).length === code.replace(/[\s-]/g, "").length) {
    const hit = spools.filter((s) => s.upc && bare(s.upc) === bare(code) && s.state !== "empty");
    if (hit.length) return { by: "barcode", spools: hit };
    return { by: "barcode", spools: [] };
  }
  const want = words(code);
  const hit = spools.filter((s) => {
    const have = new Set(words(`${s.name} ${s.material ?? ""} ${s.color ?? ""}`));
    return want.every((w) => have.has(w) || [...have].some((h) => h.startsWith(w)));
  });
  return { by: "words", spools: hit };
}

const COLOR_WORDS: Array<[string, string]> = [
  ["white", "#FFFFFF"], ["black", "#000000"], ["grey", "#808080"], ["gray", "#808080"], ["silver", "#C0C0C0"], ["red", "#D32F2F"], ["orange", "#F57C00"],
  ["yellow", "#FBC02D"], ["green", "#388E3C"], ["turquoise", "#40E0D0"], ["teal", "#008080"], ["cyan", "#00BCD4"], ["blue", "#1976D2"],
  ["purple", "#7B1FA2"], ["pink", "#F55A74"], ["brown", "#6D4C41"], ["gold", "#D4AF37"], ["beige", "#E5D3B3"],
];
const MATERIAL_WORDS = ["PETG", "PLA", "ABS", "ASA", "TPU", "PA12", "PA", "PC", "PVA", "HIPS"];

/** The words a model copied off a label, as JSON {"items":[{"name":...}]}, as one line. */
export function labelWordsOf(answer: string): string {
  const json = answer.trim().startsWith("{") ? answer.trim() : (answer.match(/\{[\s\S]*\}/)?.[0] ?? "");
  try {
    const items = (JSON.parse(json) as { items?: Array<{ name?: unknown }> }).items ?? [];
    return items.map((i) => (typeof i.name === "string" ? i.name.trim() : "")).filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 400);
  } catch { return ""; }
}

/** What a label's words say: the material, the colour (a name read as a colour), the maker (the words before the material). Heuristics only. */
export function readLabelWords(words: string): { material: string | null; color: string | null; colorName: string | null; maker: string | null } {
  const tokens = words.split(/\s+/).filter(Boolean);
  const mat = tokens.findIndex((t) => MATERIAL_WORDS.includes(t.toUpperCase().replace(/[^A-Z0-9]/g, "")));
  const material = mat >= 0 ? tokens[mat]!.toUpperCase().replace(/[^A-Z0-9]/g, "") : null;
  const hit = COLOR_WORDS.find(([name]) => tokens.some((t) => t.toLowerCase() === name));
  const hex = tokens.find((t) => /^#[0-9a-f]{6}$/i.test(t));
  const maker = mat > 0 ? tokens.slice(0, Math.min(mat, 2)).join(" ") : null;
  return { material, color: hex?.toUpperCase() ?? hit?.[1] ?? null, colorName: hit ? hit[0][0]!.toUpperCase() + hit[0].slice(1) : null, maker };
}

/** The spools a label's words could be: the material agrees, and the maker or colour name is in the spool's name. */
export function spoolsForLabel(spools: readonly Candidate[], read: ReturnType<typeof readLabelWords>): Candidate[] {
  if (!read.material && !read.maker && !read.colorName) return [];
  return spools.filter((s) => {
    if (read.material && s.material && s.material.toUpperCase() !== read.material) return false;
    const name = `${s.name} ${s.color ?? ""}`.toLowerCase();
    if (read.colorName && !name.includes(read.colorName.toLowerCase()) && !(read.color && s.color && s.color.toUpperCase() === read.color)) return false;
    return !read.maker || name.includes(read.maker.toLowerCase().split(" ")[0]!);
  });
}

/** One spool, as the page shows it. */
export function spoolView(c: Candidate) {
  return {
    id: c.id, name: c.name, material: c.material, color: c.color, color_name: nameColour(c.color), state: c.state,
    image_path: c.image ?? null, grams_left: c.gramsLeft, full_g: c.fullG ?? null, opened: c.opened, asset_id: c.assetId ?? null,
    upc: c.upc ?? null, where: c.where ?? null, on_machine: c.onMachine, last_here: c.lastHere ?? null,
  };
}
