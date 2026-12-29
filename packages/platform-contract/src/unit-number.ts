// A length typed in inches (3/4", 1 1/2 in) for a field kept in another unit.
//
// Apart from locale-number.ts on purpose: the offline station carries a copy of
// that file and cannot import the unit table.
import { readLocaleNumber, type TypedNumber } from "@cobblr/platform-contract/locale-number";
import { BUILTIN_UNITS, convertBetween, resolveUnitIn } from "@cobblr/platform-contract/unit-figure";

export function readUnitNumber(text: string, unit?: string | null, locale?: string): TypedNumber {
  const target = resolveUnitIn(unit, BUILTIN_UNITS);
  if (target?.category !== "length" || !target.factor) return readLocaleNumber(text, locale);
  const inch = resolveUnitIn("inch", BUILTIN_UNITS);
  const converted = (amount: number): number | null => {
    const value = target.code === inch?.code ? amount : convertBetween(amount, inch, target);
    return value !== null && Number.isFinite(value) ? Number(value.toPrecision(10)) : null;
  };
  const length = text.trim().replace(/^#\d+-\d+\s*[x×]\s*/i, "");
  const match = length.match(/^(?:(\d+)[\s-]+)?(\d+)\s*\/\s*(\d+)\s*(?:["″]|in(?:ch(?:es)?)?)$/i);
  if (match) {
    const denominator = Number(match[3]);
    const value = denominator > 0 ? Number(match[1] ?? 0) + Number(match[2]) / denominator : NaN;
    return { value: converted(value), ambiguous: false };
  }
  const decimal = length.match(/^(.+?)\s*(?:["″]|in(?:ch(?:es)?)?)$/i);
  if (decimal) {
    const read = readLocaleNumber(decimal[1]!, locale);
    return { ...read, value: read.value === null ? null : converted(read.value) };
  }
  return readLocaleNumber(text, locale);
}
