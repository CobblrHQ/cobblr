// Reading a field's value out of somebody's words: a listing, or what a page
// says about a product. Pure, and it knows fields (a label, a unit, a list of
// choices), never what kind of thing the text is about.

import { measureUnitCode } from "@cobblr/platform-contract/measure";

export interface FactField {
  name: string;
  label: string;
  type: string;
  unit?: string | null;
  help?: string | null;
  choices?: readonly string[] | null;
  /** A value off the list is kept too. */
  learns?: boolean | null;
  renderer?: string | null;
}

export interface Token {
  /** Folded: lower case, no accents, a decimal comma as a point. */
  text: string;
  number: boolean;
  start: number;
  end: number;
}

const fold = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** The words and numbers of a text. A number is apart from the unit written
 *  against it, so "750ml" and "750 ml" read the same. */
export function tokensOf(raw: string): Token[] {
  const text = fold(raw);
  return [...text.matchAll(/\d+(?:[.,]\d+)*|\p{L}+|%/gu)].map((m) => {
    const number = /^\d/.test(m[0]);
    return {
      text: number ? m[0].replace(/,(?=\d{3}(?:\D|$))/g, "").replace(",", ".") : m[0],
      number,
      start: m.index,
      end: m.index + m[0].length,
    };
  });
}

/** Where `phrase` stands in `tokens`, as token indexes. */
export function placesOf(tokens: readonly Token[], phrase: readonly string[]): Array<{ from: number; to: number }> {
  if (!phrase.length) return [];
  const out: Array<{ from: number; to: number }> = [];
  for (let i = 0; i + phrase.length <= tokens.length; i++) {
    if (phrase.every((w, k) => tokens[i + k]!.text === w)) out.push({ from: i, to: i + phrase.length - 1 });
  }
  return out;
}

export const phraseOf = (s: string): string[] => tokensOf(s).map((t) => t.text);

/** Choices that are an absence or an answer to a question, not a thing a
 *  text can name: "no added sulphites" is not the choice "No". */
const NOT_NAMEABLE = new Set(["other", "none", "unknown", "mixed", "various", "n a", "yes", "no", "any", "not sure"]);

/** The ways a text can say a choice: "1.5 l (magnum)" is said by either part.
 *  Empty for a choice no text names. */
function sayings(choice: string): string[][] {
  if (NOT_NAMEABLE.has(phraseOf(choice).join(" "))) return [];
  return [choice, ...choice.split(/[()/]/)]
    .map(phraseOf)
    .filter((p, i, all) => p.length > 0 && all.findIndex((q) => q.join(" ") === p.join(" ")) === i)
    .filter((p) => p.join("").length > 1 && p.some((w) => !/^[\d.]+$/.test(w)));
}

/** The choices a text names. A choice inside a longer one that is named does
 *  not count: "Napa Valley" does not also name "Napa". */
export function choicesNamed(text: string, choices: readonly string[]): string[] {
  const tokens = tokensOf(text);
  const hits = choices.flatMap((choice) => sayings(choice).flatMap((p) => placesOf(tokens, p).map((at) => ({ choice, ...at }))));
  const standing = hits.filter((h) => !hits.some((o) => o.choice !== h.choice && o.from <= h.from && o.to >= h.to && o.to - o.from > h.to - h.from));
  return [...new Set(standing.map((h) => h.choice))];
}

const UNIT_WORDS: Record<string, string[]> = { "%": ["%", "percent", "pct"] };

/** Whether the tokens from `i` are `unit`, and how many of them are. */
function unitAt(tokens: readonly Token[], i: number, unit: string): number {
  const said = UNIT_WORDS[unit.trim()] ?? [unit];
  for (const s of said) {
    const p = phraseOf(s);
    if (p.length && p.every((w, k) => tokens[i + k]?.text === w)) return p.length;
  }
  const t = tokens[i];
  const code = measureUnitCode(unit);
  return t && !t.number && code && measureUnitCode(t.text)?.toLowerCase() === code.toLowerCase() ? 1 : 0;
}

/** What a page may call a field: its label, its name, and, for a label that is
 *  initials ("ABV"), the words its help says they stand for. */
export function namesOfField(f: Pick<FactField, "name" | "label" | "help">): string[][] {
  const out = [phraseOf(f.label), phraseOf(f.name.replace(/_/g, " "))];
  const initials = f.label.trim();
  if (/^[A-Z]{2,6}$/.test(initials) && f.help) {
    const words = phraseOf(f.help);
    const want = initials.toLowerCase();
    for (let i = 0; i + want.length <= words.length; i++) {
      if ([...want].every((c, k) => words[i + k]![0] === c)) {
        out.push(words.slice(i, i + want.length));
        break;
      }
    }
  }
  return out.filter((p, i, all) => p.length > 0 && all.findIndex((q) => q.join(" ") === p.join(" ")) === i);
}

/** One end of a range: "13 to 14 %" does not say 14. */
export function inRange(text: string, tokens: readonly Token[], i: number): boolean {
  const before = tokens[i - 1];
  if (!before) return false;
  if (before.number) return /^\s*[-\u2013\u2014~]\s*$/.test(fold(text).slice(before.end, tokens[i]!.start));
  return (before.text === "to" || before.text === "and") && (!!tokens[i - 2]?.number || tokens[i - 2]?.text === "%");
}

/** How far a number may stand from the field's name: "Alcohol content by
 *  volume is 14.5 %". */
const REACH = 2;

/** The numbers a text gives for a field: written with the field's unit, beside
 *  the field's name, with no other number between. A percentage beside other
 *  words ("85% Cabernet Sauvignon") is not one. */
export function numbersBeside(text: string, f: FactField): number[] {
  const unit = f.unit?.trim();
  if (!unit) return [];
  const tokens = tokensOf(text);
  const values: Array<{ from: number; to: number; value: number }> = [];
  tokens.forEach((t, i) => {
    if (!t.number) return;
    const n = unitAt(tokens, i + 1, unit);
    const value = Number(t.text);
    if (!n || !Number.isFinite(value) || inRange(text, tokens, i)) return;
    if (unit === "%" && value > 100) return;
    values.push({ from: i, to: i + n, value });
  });
  const out = new Set<number>();
  for (const name of namesOfField(f)) {
    for (const at of placesOf(tokens, name)) {
      const near = values
        .map((v) => ({ ...v, gap: v.from > at.to ? v.from - at.to - 1 : v.to < at.from ? at.from - v.to - 1 : 0 }))
        .filter((v) => v.gap <= REACH && !tokens.slice(Math.min(v.to, at.to) + 1, Math.max(v.from, at.from)).some((t) => t.number));
      const closest = Math.min(...near.map((v) => v.gap));
      for (const v of near) if (v.gap === closest) out.add(v.value);
    }
  }
  return [...out];
}

const isEmpty = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

/** The fields of a list still without a value. */
export const emptyFields = <F extends { name: string }>(fields: readonly F[], values: Readonly<Record<string, unknown>>): F[] => fields.filter((f) => isEmpty(values[f.name]));

/** Every value a text gives for one field: the choices it names, or the numbers
 *  beside the field's name. More than one is no answer, which is the caller's
 *  to say. A measured value keeps its unit, as a person would type it. */
export function valuesSaid(text: string, f: FactField): Array<string | number> {
  if (f.renderer === "color-hex") return [];
  if (f.choices?.length) return choicesNamed(text, f.choices);
  if (f.type !== "number" && f.type !== "measure") return [];
  const said = numbersBeside(text, f);
  return f.type === "measure" ? said.map((n) => `${n} ${f.unit!.trim()}`) : said;
}
