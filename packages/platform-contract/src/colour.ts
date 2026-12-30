// One way a colour lands, whatever brought it: a hand-picked swatch
// ("#00A36C"), a tag's RGBA ("ff8800ff", OpenTag3D), a short hex ("#0af"),
// "rgb(0, 163, 108)", or a plain word ("Yellow"). Every surface that draws a
// swatch, and every writer that stores a colour, reads it through here, so
// two spools of the same colour look the same whichever door they came in by.
// A colourway name that is not a colour ("Sunset", "Banana Rama") stays a
// name: no swatch is better than a wrong one.

/** The basic colour words, as their usual swatch. Deliberately short: a word
 *  a person would write on a label, not every CSS name. */
const WORDS: Record<string, string> = {
  black: "#000000",
  white: "#ffffff",
  grey: "#808080",
  gray: "#808080",
  silver: "#c0c0c0",
  red: "#ff0000",
  orange: "#ffa500",
  apricot: "#fbceb1",
  yellow: "#ffff00",
  gold: "#ffd700",
  green: "#008000",
  lime: "#00ff00",
  teal: "#008080",
  cyan: "#00ffff",
  blue: "#0000ff",
  navy: "#000080",
  purple: "#800080",
  violet: "#ee82ee",
  magenta: "#ff00ff",
  pink: "#ffc0cb",
  brown: "#a52a2a",
  beige: "#f5f5dc",
  ivory: "#fffff0",
  natural: "#f5f0e1",
  turquoise: "#40e0d0",
  coral: "#ff7f50",
  cream: "#fff3c9",
  lavender: "#c8a8e8",
  olive: "#808000",
  burgundy: "#6d1f3a",
  peach: "#ffcba4",
  mint: "#98ffcc",
};

/** The names a person says a colour by, one list for everything that names or offers one: the picker of a new
 *  spool, "now says white PLA", and what a typed "Turquoise" or "Sky blue" means. `common` ones are offered
 *  as the quick picks. Each hex is the swatch a person means by the word, not a CSS keyword. */
export const NAMED_COLOURS: ReadonlyArray<{ name: string; hex: string; common?: boolean }> = [
  { name: "White", hex: "#ffffff", common: true },
  { name: "Black", hex: "#000000", common: true },
  { name: "Grey", hex: "#808080", common: true },
  { name: "Light grey", hex: "#c8c8c8" },
  { name: "Dark grey", hex: "#404040" },
  { name: "Silver", hex: "#c0c0c0" },
  { name: "Red", hex: "#d32f2f", common: true },
  { name: "Dark red", hex: "#8b1a1a" },
  { name: "Burgundy", hex: "#6d1f3a" },
  { name: "Orange", hex: "#f57c00", common: true },
  { name: "Peach", hex: "#ffcba4" },
  { name: "Apricot", hex: "#fbceb1" },
  { name: "Yellow", hex: "#f8cc32", common: true },
  { name: "Light yellow", hex: "#fff2a0" },
  { name: "Gold", hex: "#d4a017" },
  { name: "Cream", hex: "#fff3c9" },
  { name: "Beige", hex: "#e0cda0" },
  { name: "Ivory", hex: "#fffff0" },
  { name: "Natural", hex: "#f5f0e1" },
  { name: "Tan", hex: "#c8a165" },
  { name: "Brown", hex: "#6d4c41", common: true },
  { name: "Light green", hex: "#98e898" },
  { name: "Mint", hex: "#98ffcc" },
  { name: "Lime", hex: "#7fe000" },
  { name: "Green", hex: "#388e3c", common: true },
  { name: "Dark green", hex: "#0b4d1f" },
  { name: "Olive", hex: "#808000" },
  { name: "Teal", hex: "#008080" },
  { name: "Turquoise", hex: "#40e0d0", common: true },
  { name: "Cyan", hex: "#00e5ff" },
  { name: "Sky blue", hex: "#87ceeb" },
  { name: "Light blue", hex: "#add8e6" },
  { name: "Blue", hex: "#1976d2", common: true },
  { name: "Dark blue", hex: "#0a2a7a" },
  { name: "Navy", hex: "#000080" },
  { name: "Lavender", hex: "#c8a8e8" },
  { name: "Purple", hex: "#7b1fa2", common: true },
  { name: "Violet", hex: "#8f5fe8" },
  { name: "Magenta", hex: "#e0109f" },
  { name: "Light pink", hex: "#f8c8dc" },
  { name: "Pink", hex: "#ff9ec4", common: true },
  { name: "Hot pink", hex: "#ff4d9a" },
  { name: "Coral", hex: "#ff7f50" },
  { name: "Coral pink", hex: "#f6717f" },
];

/** Other spellings of those names a label uses. */
const NAME_ALIASES: Record<string, string> = {
  "marine blue": "#0a4a8a",
  "royal blue": "#2a4fd8",
  "sky": "#87ceeb",
  "aqua": "#40e0d0",
  "grey": "#808080",
  "gray": "#808080",
  "light gray": "#c8c8c8",
  "dark gray": "#404040",
  "off white": "#f5f0e1",
  "jade white": "#f2f5f0",
  "bone white": "#f2ecda",
  "burnt orange": "#cc5500",
  "forest green": "#0b4d1f",
  "lilac": "#c8a8e8",
};

const NAME_LOOKUP: Record<string, string> = {
  ...Object.fromEntries(NAMED_COLOURS.map((c) => [c.name.toLowerCase(), c.hex])),
  ...NAME_ALIASES,
};

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");

/** `#rrggbb` (lower case) for anything that names a colour, else null. */
export function normalizeColour(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  let m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/.exec(v);
  if (m) return m[2] === "00" ? null : `#${m[1]}`;
  // A short hex only with its "#": bare, "fed" and "ace" are words.
  m = /^#([0-9a-f])([0-9a-f])([0-9a-f])([0-9a-f])?$/.exec(v);
  if (m) return m[4] === "0" ? null : `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`;
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v);
  if (m) return m[4] !== undefined && Number(m[4]) === 0 ? null : `#${hex2(+m[1]!)}${hex2(+m[2]!)}${hex2(+m[3]!)}`;
  return WORDS[v] ?? NAME_LOOKUP[v.replace(/[\s_-]+/g, " ")] ?? null;
}

/** How a colour is STORED: a hex spelling (any length, a tag's RGBA, rgb())
 *  becomes `#rrggbb`; anything else, a colour word or a colourway name
 *  ("Royal Blue", "Sunset"), is kept as written. A colour field that is a
 *  type's key keeps matching the names it already holds; only two spellings
 *  of one hex become one. */
export function canonicalColour(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const v = value.trim();
  if (!v || /^[a-z\s]+$/i.test(v)) return value;
  return normalizeColour(v) ?? value;
}

/** The colour a thing's NAME says, when its colour field is empty: the last
 *  colour word in it ("…Banana Rama …, Yellow" is yellow). Null when none. */
export function colourFromName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const words = name.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  for (let i = words.length - 1; i >= 0; i--) {
    const hit = WORDS[words[i]!];
    if (hit) return hit;
  }
  return null;
}

/** The last colour word in a name, capitalised ("…, Yellow" → "Yellow"). */
export function colourWordFromName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const words = name.split(/[^A-Za-z]+/).filter(Boolean);
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i]!.toLowerCase();
    if (WORDS[w]) return w[0]!.toUpperCase() + w.slice(1);
  }
  return null;
}

const MATERIALS: Array<[RegExp, string]> = [
  [/\bpet-?g\b/i, "PETG"],
  [/\bpla\+|\bpla plus\b/i, "PLA+"],
  [/\bpla\b/i, "PLA"],
  [/\basa\b/i, "ASA"],
  [/\babs\b/i, "ABS"],
  [/\btpu\b/i, "TPU"],
  [/\bnylon\b|\bpa(?:6|12)?\b/i, "Nylon"],
  [/\bpolycarbonate\b|\bpc\b/i, "PC"],
  [/\bpva\b/i, "PVA"],
];

/** What a filament's product name says about the fields a type is keyed on,
 *  for a record whose fields came in empty (a scan that read only the name):
 *  "Cookiecad Silk PLA …, 1.75mm 1kg" is PLA, 1.75 mm. Only what the name
 *  plainly states; never a guess past it. */
export function filamentFieldsFromName(name: unknown): { material?: string; diameter?: string; color?: string } {
  if (typeof name !== "string") return {};
  const out: { material?: string; diameter?: string; color?: string } = {};
  for (const [re, m] of MATERIALS) {
    if (re.test(name)) {
      out.material = m;
      break;
    }
  }
  const d = /\b(1\.75|2\.85|3(?:\.0)?)\s*mm\b/i.exec(name);
  if (d) out.diameter = `${d[1] === "3" || d[1] === "3.0" ? "2.85" : d[1]} mm`;
  // As the maker's NAME for the colour, the way a scan stores it: the swatch
  // draws its colour word, and a key field keeps holding names.
  const phrase = colourPhraseFromName(name);
  if (phrase) out.color = phrase;
  return out;
}

/** Words a product name puts before a colour that belong to the product
 *  line, not the colour: "PLA Basic Jade White" is Jade White. */
const NOT_COLOUR = new Set(["basic", "matte", "pro", "plus", "tough", "premium", "high", "speed", "hs", "hf", "filament", "kg", "mm", "g"]);

/** The colour a product name gives, in the maker's own words: "Polymaker PLA
 *  Royal Blue 1.75mm" is Royal Blue, not Blue. The last colour word, with the
 *  words just before it that sit between it and the material or size (so a
 *  brand at the front is never read as a shade), or that open its own
 *  comma-separated part ("…Banana Rama, Yellow"). Null when no colour word. */
export function colourPhraseFromName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const segments = name.split(",");
  for (let si = segments.length - 1; si >= 0; si--) {
    const seg = segments[si]!;
    const tokens = seg.match(/[A-Za-z]+\+?|[0-9.]+/g) ?? [];
    let at = -1;
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (WORDS[tokens[i]!.toLowerCase()]) {
        at = i;
        break;
      }
    }
    if (at < 0) continue;
    const isMarker = (t: string) => /^[0-9.]+$/.test(t) || MATERIALS.some(([re]) => re.test(t)) || NOT_COLOUR.has(t.toLowerCase());
    let from = at;
    while (from > 0 && !isMarker(tokens[from - 1]!)) from--;
    // Nothing marks where the colour starts and the part does not open with
    // it: keep the colour word alone rather than swallow a brand.
    const bounded = from === 0 ? tokens.slice(0, at).length === 0 || si > 0 : true;
    if (!bounded) from = at;
    return tokens
      .slice(from, at + 1)
      .map((t) => t[0]!.toUpperCase() + t.slice(1))
      .join(" ");
  }
  return null;
}

// ── More than one colour (gradient and multi-colour filament, variegated yarn)
//
// A colour value that is several colours is still ONE string, so it lives in
// the same text field, round-trips through export and import, and compares as
// a key: `gradient(#ee0979, #ff6a00)` blends along the length, `multi(#c0c0c0,
// #ffd700)` is hard segments (dual- and tri-colour silk). 2 to 4 colours, the
// same count a tag's color_1..color_4 carries. A single colour is unchanged.

export type ColourStyle = "solid" | "gradient" | "multi";
export interface ColourSpec {
  style: ColourStyle;
  /** `#rrggbb`, in order; one for solid, 2 to 4 otherwise. */
  colours: string[];
}

export const MAX_COLOURS = 4;

/** Colourways whose name IS a well-known run of colours. Only names that mean
 *  the same thing from any maker. */
const COLOURWAYS: Record<string, ColourSpec> = {
  rainbow: { style: "gradient", colours: ["#e40303", "#ffed00", "#008026", "#004dff"] },
};

/** What a stored colour value shows, or null when it names no colour. */
export function parseColour(value: unknown): ColourSpec | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  const m = /^(gradient|multi)\(\s*(.+)\s*\)$/i.exec(v);
  if (m) {
    const colours = m[2]!.split(",").map((p) => normalizeColour(p)).filter((c): c is string => !!c).slice(0, MAX_COLOURS);
    if (colours.length >= 2) return { style: m[1]!.toLowerCase() as ColourStyle, colours };
    return colours.length === 1 ? { style: "solid", colours } : null;
  }
  const one = normalizeColour(v);
  if (one) return { style: "solid", colours: [one] };
  return COLOURWAYS[v.toLowerCase()] ?? null;
}

/** The stored form of a spec: a single colour as its hex, several as
 *  `gradient(...)` or `multi(...)`. */
export function formatColour(spec: ColourSpec): string {
  const cs = spec.colours.map((c) => normalizeColour(c) ?? c).slice(0, MAX_COLOURS);
  if (cs.length <= 1 || spec.style === "solid") return cs[0] ?? "";
  return `${spec.style}(${cs.join(", ")})`;
}

/** The CSS background that draws a spec: a fill, a blend, or hard segments. */
export function colourFill(spec: ColourSpec): string {
  const cs = spec.colours;
  if (spec.style === "solid" || cs.length === 1) return cs[0]!;
  if (spec.style === "gradient") return `linear-gradient(90deg, ${cs.join(", ")})`;
  const step = 100 / cs.length;
  const stops = cs.flatMap((c, i) => [`${c} ${(i * step).toFixed(2)}%`, `${c} ${((i + 1) * step).toFixed(2)}%`]);
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

/** The same colour names for a screen reader as for visible text. */
export function colourLabel(spec: ColourSpec): string {
  return nameColour(formatColour(spec)) ?? "Colour not known";
}

/** Several colours a product NAME plainly says: "Dual Color Red and Blue",
 *  "Tri-Color Silk Gold Silver Copper" (segments), "Gradient Blue Green", or a
 *  known colourway ("Rainbow"). Null for a single colour or a colourway name
 *  that is not a colour ("Sunset"), which stays a name, never a guess. */
export function coloursFromName(name: unknown): ColourSpec | null {
  if (typeof name !== "string") return null;
  const lower = name.toLowerCase();
  const words = lower.split(/[^a-z]+/).filter(Boolean);
  for (const w of words) if (COLOURWAYS[w]) return COLOURWAYS[w]!;
  const colours = [...new Set(words.filter((w) => WORDS[w]).map((w) => WORDS[w]!))].slice(0, MAX_COLOURS);
  if (colours.length < 2) return null;
  if (/\bgradient\b|\bombre\b|\bfade\b/.test(lower)) return { style: "gradient", colours };
  if (/\b(dual|tri|triple|multi|two|three)[- ]?(colou?r|tone)\b|\bcoextrud/.test(lower)) return { style: "multi", colours };
  return null;
}

// ── Saying a colour in words
//
// A person reads "white", never "#FFFFFF". The name is the nearest on NAMED_COLOURS by a perceptual
// distance (CIE Lab, so a pale pink is not "white" because its channels are close).

function lab(hex: string): [number, number, number] {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const x = (0.4124 * c[0]! + 0.3576 * c[1]! + 0.1805 * c[2]!) / 0.95047;
  const y = 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
  const z = (0.0193 * c[0]! + 0.1192 * c[1]! + 0.9505 * c[2]!) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}

const NAMED_LAB = NAMED_COLOURS.map((c) => ({ name: c.name.toLowerCase(), lab: lab(c.hex) }));

function nearestName(hex: string): string {
  const l = lab(hex);
  let best = NAMED_LAB[0]!;
  let d = Infinity;
  for (const n of NAMED_LAB) {
    const e = Math.hypot(n.lab[0] - l[0], n.lab[1] - l[1], n.lab[2] - l[2]);
    if (e < d) { d = e; best = n; }
  }
  return best.name;
}

/** A colour value in a person's words: "white", "coral pink", "red to orange gradient". A value that names no
 *  colour ("Sunset") is returned as written; empty gives null. */
export function nameColour(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const spec = parseColour(value);
  if (!spec) {
    const v = value.trim();
    if (/^(gradient|multi)\(/i.test(v)) return "multi-colour";
    return /#|^rgba?\(|^[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(v) ? "colour not known" : v;
  }
  const names = spec.colours.map(nearestName);
  if (spec.style === "solid" || names.length === 1) return names[0]!;
  const list = names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return spec.style === "gradient" ? `${names[0]} to ${names.at(-1)} gradient` : list;
}
