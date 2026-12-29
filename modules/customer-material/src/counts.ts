// What a line's counts add up to. One copy: the page, the packing list, the
// invoice and the floor all read these, so none of them says a different
// number of the customer's parts is here.

export interface LineCounts {
  qty_received: string | number;
  qty_processed: string | number;
  qty_scrapped: string | number;
  qty_short: string | number;
  qty_consumed?: string | number;
  qty_returned: string | number;
  qty_returned_unprocessed?: string | number;
  qty_invoiced: string | number;
}

/** Four places, as the columns keep them: 0.1 + 0.2 never reads as over. */
export const q4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export function countsOf(l: LineCounts) {
  const received = Number(l.qty_received);
  const processed = Number(l.qty_processed);
  const scrapped = Number(l.qty_scrapped);
  const short = Number(l.qty_short);
  const consumed = Number(l.qty_consumed ?? 0);
  const returned = Number(l.qty_returned);
  const returned_unprocessed = Number(l.qty_returned_unprocessed ?? 0);
  const invoiced = Number(l.qty_invoiced);
  const here = q4(received - scrapped - short - consumed - returned);
  return {
    received, processed, scrapped, short, consumed, returned, returned_unprocessed, invoiced,
    /** Still in our hands. */
    here,
    /** Not worked on, scrapped or missing yet. */
    to_do: Math.min(here, q4(received - processed - scrapped - short - consumed - returned_unprocessed)),
    /** Good pieces done and still here. */
    ready: Math.max(0, Math.min(here, q4(processed - returned + returned_unprocessed))),
    to_invoice: q4(processed - invoiced),
  };
}

export type Counts = ReturnType<typeof countsOf>;

/** Why this report cannot be right, or null. The database refuses it too;
 *  this is the sentence a person can act on. */
export function refusalFor(c: Counts, add: { processed?: number; scrapped?: number; short?: number }, what: string): string | null {
  const p = add.processed ?? 0;
  const s = add.scrapped ?? 0;
  const m = add.short ?? 0;
  if ([p, s, m].some((n) => !Number.isFinite(n) || n < 0) || p + s + m <= 0) return "Say how many were processed, scrapped or missing.";
  const left = q4(c.received - c.processed - c.scrapped - c.short - c.consumed - c.returned_unprocessed);
  if (q4(p + s + m) <= left) {
    return q4(s + m) > c.here ? `Only ${c.here} of ${what} are still here.` : null;
  }
  return left <= 0
    ? `All ${c.received} of ${what} are already accounted for. To scrap one that was counted as processed, undo that count first.`
    : `Only ${left} of ${what} are left to count: ${c.received} came in.`;
}
