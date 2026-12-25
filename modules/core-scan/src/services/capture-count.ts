// A typed thing that starts with a count: "2 litres of milk", "3 skeins of blue
// wool", "4 monstera plants". The count is the quantity the person has; the rest
// is the name. The matchmaker used to cut the count off the name and keep it only
// for a short list of units, so "2 litres of milk" filed as "Litres of milk" x1.

/** A word that follows a count and is the measure or the container, not the thing. */
const UNIT =
  "skeins?|balls?|spools?|rolls?|packs?|packets?|boxe?s?|bottles?|cans?|bags?|units?|pcs?|pieces?|" +
  "litres?|liters?|l|ml|cl|dl|kg|g|gr|grams?|kilos?|lbs?|pounds?|oz|ounces?|dozen|loaf|loaves|" +
  "cartons?|jars?|tins?|tubs?|tubes?|bunch(?:es)?|heads?|pairs?|sets?|sheets?|sticks?|bars?|slices?|" +
  "cups?|tbsp|tsp|pints?|gallons?|sacks?|reams?|meters?|metres?|m|ft|feet|yards?";

/** After a bare count, a word that makes the number part of the name ("3 inch bolts", "100 ohm resistor"). */
const MEASURE_OF_THE_NAME =
  /^(in|inch|inches|mm|cm|ohm|ohms|k|kohm|watt|watts|w|v|volt|volts|amp|amps|a|gb|tb|mb|hz|khz|mhz|stroke|way|pin|point|degree|degrees|day|days|year|years|am|pm|d|st|nd|rd|th|gen|series|inch|percent|%)\b/i;

/** With no unit, no "x" and no "of" to say it is a count, a number is one only when it is small: a year
 *  ("1967 penny"), a model or a size ("911 turbo") is part of the name. */
const LARGEST_BARE_COUNT = 100;

/** Every word capitalised reads as a title ("7 Wonders"), whose number is part of it. */
const isTitle = (rest: string) => /^\p{Lu}\p{Ll}/u.test(rest) && rest.split(/\s+/).every((w) => /^\p{Lu}/u.test(w));

export type CaptureCount = { quantity?: number; name: string };

/** The count and the name in a typed thing. A decimal ("0.9 degree stepper"), a
 *  "3D printer", a measure of the name ("3 inch bolts"), a year or a title number
 *  keep their number in the name. */
export function parseCaptureCount(raw: string): CaptureCount {
  let s = raw.replace(/^\s*(a|an|the)\s+/i, "");
  const m = s.match(/^\s*(\d{1,4})(?!\.\d)(?:\s*[x×](?=\s)|\s+)(.+)$/is) ?? s.match(/^\s*(\d{1,4})\s*[x×]\s+(.+)$/is);
  if (!m) return { name: stripLeadingUnit(s) };
  const n = Number(m[1]);
  let rest = m[m.length - 1]!.trim();
  const unit = rest.match(new RegExp(`^(${UNIT})\\b\\.?\\s*`, "i"));
  if (unit) rest = rest.slice(unit[0].length);
  else if (MEASURE_OF_THE_NAME.test(rest)) return { name: stripLeadingUnit(s) };
  else if (!/^\s*\d+\s*[x×]/i.test(s) && !/^of\s/i.test(rest) && (n > LARGEST_BARE_COUNT || isTitle(rest))) return { name: stripLeadingUnit(s) };
  rest = rest.replace(/^of\s+/i, "").trim();
  if (!rest) return { name: stripLeadingUnit(s) };
  return n > 0 ? { quantity: n, name: rest } : { name: rest };
}

function stripLeadingUnit(s: string): string {
  return s
    .replace(/^(skeins?|balls?|spools?|rolls?|packs?|boxes?|bottles?|cans?|bags?|units?|pcs?|pieces?)\b\s*/i, "")
    .replace(/^of\s+/i, "")
    .trim();
}
