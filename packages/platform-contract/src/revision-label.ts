// The label of the next revision: A, B, C … Y, AA; or 1, 2, 3; or 1.0, 1.1.
//
// Letters read as numbers or as each other on a shop-floor print (I, O, Q, S, X
// and Z) are left out, the way engineering drawings leave them out. A person may
// always type a label of their own; this only offers the next one.

const LETTERS = "ABCDEFGHJKLMNPRTUVWY";

export const FIRST_REVISION = "A";

export function nextRevisionLabel(current: string | null | undefined): string {
  const now = (current ?? "").trim();
  if (!now) return FIRST_REVISION;
  const number = /^(.*?)(\d+)$/.exec(now);
  if (number) return `${number[1]}${String(Number(number[2]) + 1).padStart(number[2]!.length, "0")}`;
  const letters = /^(.*?)([A-Za-z]+)$/.exec(now);
  if (!letters) return `${now}.1`;
  const lower = letters[2] === letters[2]!.toLowerCase();
  const chars = [...letters[2]!.toUpperCase()];
  let i = chars.length - 1;
  for (; i >= 0; i--) {
    // A left-out letter someone typed moves on to the next one that is used.
    const next = [...LETTERS].find((l) => l > chars[i]!);
    if (next) {
      chars[i] = next;
      break;
    }
    chars[i] = "A";
  }
  if (i < 0) chars.unshift("A");
  const label = chars.join("");
  return `${letters[1]}${lower ? label.toLowerCase() : label}`;
}

/** The next label none of `taken` uses, compared without case. */
export function freeRevisionLabel(current: string | null | undefined, taken: readonly string[]): string {
  const used = new Set(taken.map((t) => t.trim().toLowerCase()));
  let label = nextRevisionLabel(current);
  while (used.has(label.toLowerCase())) label = nextRevisionLabel(label);
  return label;
}
