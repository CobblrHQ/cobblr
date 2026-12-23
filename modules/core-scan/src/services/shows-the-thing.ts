// Does a picture the web handed back show the thing it is offered for?
//
// The ranking (catalogScore) orders a pool; it never says no, so the best of a
// bad pool still won. Three "Custom Sheet Metal Printer" records, brand
// "Custom Sheet Metal", each got the same marketing banner for sheet-metal
// fabrication: a headline, a welding torch, a cabinet, and no printer. Every
// word it shared with the record was the maker's name.
//
// So a picture is put on a record only when its own words agree with what the
// record IS, and the maker's name is not what it is:
//   • a banner or a graphic is never a product photo (shape, or what it says
//     it is: a logo, an infographic, a company's services page);
//   • the record's model number, when its name has one, has to be in what the
//     picture is called, and otherwise its head noun ("printer", "spool",
//     "drill"): a new "Prusa MK4 3D printer" was given a Prusa XL, because any
//     printer said "printer" (#8651);
//   • a picture comparing several, or of a part made for the thing ("Hotend
//     kit for Prusa MK4/XL"), is not a picture of it;
//   • every word that tells the model from its siblings ("Pro", "Mini",
//     "Metal", a number in the model) has to be in it: a Simple Metal was
//     shown for a Simple Pro (#10058);
//   • the brand's words count for nothing either way.
// Not sure means no: a record with no picture is better than one with a wrong
// picture, which reads as the platform saying something false about it.
// Heuristics only; the AI pick, when somebody asks for one, chooses among the
// pictures that pass.

import type { DdgImageResult } from "./ddg-images.js";
import { isColorWord, withoutUnitNumber } from "./ddg-images.js";
import { variantClash } from "./picture-agrees.js";

export interface ThingToPicture {
  /** The record's name, as the person wrote it. */
  name: string;
  /** Its maker, when the record says. Never evidence the picture is right. */
  brand?: string | null;
}

export type PictureVerdict = { ok: true } | { ok: false; reason: string };

const FILLER = new Set(["a", "an", "the", "and", "with", "for", "of", "in", "on", "by", "to", "new", "set", "pack", "pcs", "pc", "kit", "x"]);
/** Words that carry a digit but describe a kind of thing, not one model. */
const DESCRIPTORS = new Set(["2d", "3d", "4k", "8k", "4g", "5g", "hd", "uhd"]);
/** A quantity or a size: "100g", "17in", "2", "1.75mm". Says nothing about what. */
const MEASURE = /^\d+([.,]\d+)?(mm|cm|m|in|inch|ft|g|kg|mg|ml|l|oz|lb|lbs|w|v|mah|pcs|pc|pack|ct)?$/;
/** What a picture says it is when it is not a photo of a product. */
/** A picture of several things set side by side. */
const COMPARISON = /\b(vs|versus|compared|comparison)\b/;
const GRAPHIC = /\b(banners?|headers?|logos?|infographics?|brochures?|flyers?|collages?|clip ?art|illustrations?|vectors?|icons?|wallpapers?|templates?|diagrams?|charts?|screenshots?|services|solutions|manufacturing|fabrication|capabilities|company|industries|ai[- ]generated|renders?|mock-?ups?)\b/;

/** Words that tell one model of a line from the next. */
const VARIANT_WORDS = new Set(["pro", "plus", "mini", "max", "metal", "ultra", "lite", "xl"]);
/** A number after one of these, or before a unit, is a count or a size. */
const NOT_BEFORE_A_MODEL = new Set(["no", "number", "unit", "pack", "of", "set", "lot", "qty", "size", "weight", "gauge", "grade", "the", "and", "x"]);
const UNIT_WORD = /^(mm|cm|m|in|inch|inches|ft|g|kg|mg|ml|l|oz|lb|lbs|w|v|a|mah|ah|wh|hp|gb|tb|pc|pcs|pack|ct|count|piece|pieces|sheets?|rolls?|yd|yards?|gal|qt|pt|x)$/;

const tokens = (text: string): string[] => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** What the picture is called: its title, and the file name in its address,
 *  which on a library or a shop is often the only honest label it has. */
function pictureWords(r: DdgImageResult): string[] {
  let file = "";
  try {
    file = decoded(new URL(r.url).pathname.split("/").pop() ?? "").replace(/\.[a-z0-9]{2,5}$/i, "");
  } catch {
    /* not a URL: the title alone */
  }
  return tokens(`${r.title ?? ""} ${file}`);
}

/** The words that say what the record is: its name without the maker's words,
 *  colours, sizes and filler. The head noun is the last of them ("Printer" in
 *  "Custom Sheet Metal Printer Black"); a model number is kept apart. */
export function whatItIs(item: ThingToPicture): { head: string | null; models: string[] } {
  const brand = new Set(tokens(item.brand ?? ""));
  const words = tokens(item.name).filter((w) => !brand.has(w) && !FILLER.has(w) && !isColorWord(w) && !MEASURE.test(w));
  const models = words.filter((w) => /\d/.test(w) && /[a-z]/.test(w) && !DESCRIPTORS.has(w));
  const nouns = words.filter((w) => !/\d/.test(w) && w.length >= 3 && !VARIANT_WORDS.has(w));
  return { head: nouns[nouns.length - 1] ?? null, models };
}

function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** One word naming the same thing: the word, its plural, or a spelling one
 *  letter off ("whiskey"/"whisky") once the word is long enough to be sure. */
function sameWord(want: string, have: string): boolean {
  if (want === have) return true;
  const stem = (w: string) => w.replace(/(ies|es|s)$/, "");
  if (stem(want) === stem(have)) return true;
  return want.length >= 6 && editDistanceAtMostOne(want, have);
}

/** The words that tell this model from its siblings, as the name writes them. */
export function modelWords(item: ThingToPicture): string[] {
  const brand = new Set(tokens(item.brand ?? ""));
  const written = withoutUnitNumber(item.name).match(/#?[A-Za-z0-9]+(?:[.,]\d+)*/g) ?? [];
  const lower = written.map((w) => w.toLowerCase());
  return written.filter((_, i) => {
    const w = lower[i]!;
    if (w.startsWith("#") || brand.has(w)) return false;
    if (VARIANT_WORDS.has(w)) return true;
    if (/^\d{1,5}$/.test(w)) {
      const before = lower[i - 1];
      return !!before && /^[a-z]+$/.test(before) && !NOT_BEFORE_A_MODEL.has(before) && !UNIT_WORD.test(lower[i + 1] ?? "");
    }
    return /\d/.test(w) && /[a-z]/.test(w) && !DESCRIPTORS.has(w) && !MEASURE.test(w);
  });
}

/** Which of them the picture does not say: none for a picture that may be set
 *  by itself. "MK 4" and "Ender3" say the same as "MK4" and "Ender 3". */
export function missingModelWords(r: DdgImageResult, item: ThingToPicture): string[] {
  const words = pictureWords(r);
  const said = new Set(words);
  words.forEach((w, i) => said.add(w + (words[i + 1] ?? "")));
  const named = tokens(item.name);
  return modelWords(item).filter((written) => {
    const m = written.toLowerCase();
    if (said.has(m)) return false;
    if (/\d/.test(m) && /[a-z]/.test(m) && words.join(" ").includes(m)) return false;
    return !words.some((w) => w.endsWith(m) && named.includes(w.slice(0, -m.length)));
  });
}

/** The variant words alone ("Pro", "Metal"), for a scanned item: its name
 *  carries colourway and pack codes no listing repeats. */
export function missingVariantWords(r: DdgImageResult, item: ThingToPicture): string[] {
  return missingModelWords(r, item).filter((w) => VARIANT_WORDS.has(w.toLowerCase()));
}

/** "… for Prusa MK4": the words after a "for" name the record, so the picture
 *  is of something made to go with it. */
function madeFor(title: string[], item: ThingToPicture, head: string | null, models: string[]): boolean {
  const own = new Set([...tokens(item.brand ?? ""), ...models, ...(head ? [head] : [])]);
  return title.some((w, i) => w === "for" && title.slice(i + 1, i + 4).some((t) => own.has(t) || models.some((m) => t.includes(m))));
}

export function showsTheThing(r: DdgImageResult, item: ThingToPicture): PictureVerdict {
  if (r.width && r.height) {
    const ar = r.width / r.height;
    if (ar > 2 || ar < 0.4) return { ok: false, reason: "a banner, not a photo of one thing" };
  }
  const own = new Set([...tokens(item.name), ...tokens(item.brand ?? "")]);
  const graphic = (r.title ?? "").toLowerCase().match(GRAPHIC)?.[0];
  if (graphic && !tokens(graphic).some((w) => own.has(w))) return { ok: false, reason: `says it is ${graphic}, not the thing` };

  const { head, models } = whatItIs(item);
  const named = tokens(item.name);
  const title = tokens(r.title ?? "");
  if (title.some((w) => COMPARISON.test(w)) && !named.some((w) => COMPARISON.test(w))) return { ok: false, reason: "compares several, not a photo of one" };
  if (!named.includes("for") && madeFor(title, item, head, models)) return { ok: false, reason: "a part made for it, not it" };
  const words = pictureWords(r);
  // The other variant of the same thing ("(wooden)" for an "(acrylic)"
  // record) shares every word the checks below look for (#9971).
  const otherVariant = variantClash(item.name, words.join(" "));
  if (otherVariant) return { ok: false, reason: `the other variant: ${otherVariant}` };
  const joined = words.join(" ");
  if (models.length && !models.some((m) => joined.includes(m))) return { ok: false, reason: `never says ${models[0]}` };
  const missing = missingModelWords(r, item);
  if (missing.length) return { ok: false, reason: `never says ${missing.join(", ")}` };
  if (models.length || (head && words.some((w) => sameWord(head, w)))) return { ok: true };
  if (head) return { ok: false, reason: `never says ${head}` };
  if (modelWords(item).length) return { ok: true };
  return { ok: false, reason: "the name says only who made it, not what it is" };
}

/** The picture to suggest for a record: the best-ranked one that shows it, or
 *  none. `items` arrives ranked; the first that passes wins. */
export function pickPhotoOf(items: readonly DdgImageResult[], item: ThingToPicture): DdgImageResult | null {
  return items.find((r) => r.url && showsTheThing(r, item).ok) ?? null;
}

/** A strip a person chooses from keeps every picture (they may know better),
 *  but the ones that show the record come first, in their ranked order. */
export function showingFirst<T extends DdgImageResult>(items: readonly T[], item: ThingToPicture): T[] {
  const shows = items.filter((r) => showsTheThing(r, item).ok);
  return [...shows, ...items.filter((r) => !shows.includes(r))];
}
