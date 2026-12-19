// A scan's count is not a weight. A spool kept in kilograms holds what is LEFT
// in its quantity, so filing "1 spool" as a quantity of 1 wrote "1 kg left"
// on a 2.3 kg spool, and an open one read as unopened stock (#9944).
//
// For a target whose quantity is a measure, the intake count never becomes
// the quantity. The quantity is a weight the item itself carries, or nothing:
//   - a measured remaining weight, when the item has one;
//   - a sealed (or unstated) one: its net weight, the initial weight or the
//     size on its label;
//   - an open one with no weighing: not weighed. The record starts at the
//     column's own zero and says so (`not_weighed`), never a guess.
//
// Pure; the caller supplies the unit conversions.

export interface IntakeFacts {
  state?: unknown;
  remaining_g?: unknown;
  initial_g?: unknown;
  size?: unknown;
}

/** A weight written in the item's own words: "2.3 kg", "500g", "1 lb". */
export function weightInGrams(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const m = text.trim().toLowerCase().match(/^(\d+(?:[.,]\d+)?)\s*(kg|g|lb|lbs|oz)$/);
  if (!m) return null;
  const n = Number(m[1]!.replace(",", "."));
  if (!Number.isFinite(n) || n <= 0) return null;
  return n * ({ kg: 1000, g: 1, lb: 453.592, lbs: 453.592, oz: 28.3495 } as const)[m[2] as "kg" | "g" | "lb" | "lbs" | "oz"];
}

const positive = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

const isOpen = (state: unknown) => typeof state === "string" && /^(open|opened|in use)$/i.test(state.trim());

/** The grams a record may start with, or null when none is known. */
export function startingGrams(f: IntakeFacts): number | null {
  const measured = positive(f.remaining_g);
  if (measured != null) return measured;
  if (isOpen(f.state)) return null;
  return positive(f.initial_g) ?? weightInGrams(f.size);
}
