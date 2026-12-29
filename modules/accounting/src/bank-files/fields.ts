// What every bank format has to get right before it writes a value: whole
// cents, a real date, and text a bank's system can read.

/** Dollars as integer cents. A fraction of a cent is refused, not rounded away. */
export function wholeCents(amount: number): number {
  // MONEY-OK: a bank file carries US cents, and an amount that is not whole cents is refused below, never rounded away
  const cents = Math.round(amount * 100);
  if (!Number.isSafeInteger(cents) || Math.abs(amount * 100 - cents) > 1e-6) throw new Error(`The amount ${amount} is not a whole number of cents.`);
  return cents;
}

export function dateParts(day: string): { y: string; m: string; d: string } {
  const [, y, m, d] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) ?? [];
  if (!y || !m || !d || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) throw new Error(`"${day}" is not a date written as YYYY-MM-DD.`);
  return { y, m, d };
}

/** Accents come off; anything else outside printable ASCII is dropped. */
export const ascii = (text: string): string => text.normalize("NFKD").replace(/\s+/g, " ").replace(/[^ -~]/g, "").trim();
