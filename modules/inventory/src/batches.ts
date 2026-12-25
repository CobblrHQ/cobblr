// Several of the same thing, received on different days, each good until its own
// date.
//
// Four prepared meals in the fridge are not "qty 4, expires on X". Two came
// Sunday and two came Wednesday, and the Sunday pair goes off first. A single
// qty with a single date cannot say that: increment it and the new container
// inherits the old deadline, or overwrites it and hides the old one from
// expiring. Either way somebody finds a spoiled container.
//
// THE DESIGN THAT KEEPS EVERYTHING ELSE WORKING: the visible `expires_on` stays
// the EARLIEST batch's date, and visible `qty` stays the sum. So the expiry
// sweeper, the "use it or lose it" view, the vending status dot and every wire
// carry on reading exactly what they read before, and none of them learn about
// batches. The detail is additive underneath, and it is what the drill-down
// renders:
//
//     2 received 18 Aug, use by today
//     2 received 21 Aug, use by 28 Aug
//
// The user is told to eat the oldest one. The others are fine, and saying so is
// the difference between a useful warning and one that cries wolf about
// everything in the fridge.

import { goodUntil } from "@cobblr/platform-contract/fresh-lot";

export interface Batch {
  /** ISO date (YYYY-MM-DD) this lot arrived. */
  received_on: string;
  /** ISO date it stops being good. */
  expires_on: string;
  /** How many of this lot are left. */
  qty: number;
  /** The lot number printed on the box, when there is one. Two deliveries on
   *  one day with one date but different lot numbers stay two lots: a recall
   *  names a lot, not a date. */
  lot?: string;
}

/** Oldest-expiring first. Ordering is not cosmetic: consumption takes from the
 *  front, and `expires_on` reads the front. */
export function sortBatches(batches: Batch[]): Batch[] {
  // A lot with no date sorts LAST, not first. An empty string compares below
  // every real date, so the naive comparison put undated stock at the front and
  // made it the thing the user gets warned about - with no date to show.
  const rank = (x: Batch) => (x.expires_on ? 0 : 1);
  return [...batches].sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return a.expires_on === b.expires_on
      ? a.received_on.localeCompare(b.received_on)
      : a.expires_on.localeCompare(b.expires_on);
  });
}

/** The one place a quantity is tidied. The count column keeps nine decimals,
 *  so a lot is rounded to nine too: half a kilo stays half a kilo, and
 *  0.1 + 0.2 stays 0.3 instead of 0.30000000000000004. Nothing else rounds a
 *  lot's quantity, and nothing rounds it to a whole number. */
export function roundQty(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 1e9) / 1e9;
  return r === 0 ? 0 : r;
}

/** Sum of what is actually there. The visible qty. */
export function batchQty(batches: Batch[]): number {
  return roundQty(batches.reduce((n, b) => n + Math.max(0, b.qty), 0));
}

/** The date the visible `expires_on` should carry: the soonest one still held.
 *  Null when nothing is left, so a cleared item stops claiming a deadline. */
export function earliestExpiry(batches: Batch[]): string | null {
  // Only dated lots have a deadline to report. Stock that arrived by a route
  // that recorded no date has no claim on the warning.
  const live = batches.filter((b) => b.qty > 0 && b.expires_on);
  if (live.length === 0) return null;
  return sortBatches(live)[0]!.expires_on;
}

/**
 * Another one (or several) arrived today.
 *
 * Two taps on the same day become one batch of two rather than two batches of
 * one - that is how they arrived, it is how the drill-down should read, and it
 * keeps the list short for anything bought weekly for a year.
 */
export function addBatch(
  batches: Batch[],
  add: { received_on: string; expires_on: string; qty?: number; lot?: string },
): Batch[] {
  const qty = roundQty(add.qty ?? 1);
  if (!(qty > 0)) return batches;
  const lot = add.lot?.trim() || undefined;
  const same = batches.find(
    (b) => b.received_on === add.received_on && b.expires_on === add.expires_on && (b.lot || undefined) === lot,
  );
  if (same) {
    return sortBatches(batches.map((b) => (b === same ? { ...b, qty: roundQty(b.qty + qty) } : b)));
  }
  return sortBatches([...batches, { received_on: add.received_on, expires_on: add.expires_on, qty, ...(lot ? { lot } : {}) }]);
}

/**
 * Eat one. Always from the oldest lot, because that is the one the warning
 * named - taking from anywhere else would leave the warning standing after the
 * user did what it asked.
 *
 * Returns the batches AND which date was consumed, so a caller can say "that
 * was the one expiring today" rather than guessing.
 */
export function consumeOldest(
  batches: Batch[],
  count = 1,
): { batches: Batch[]; consumed: Array<{ expires_on: string; qty: number }> } {
  let left = roundQty(count);
  const out = sortBatches(batches).map((b) => ({ ...b }));
  const consumed: Array<{ expires_on: string; qty: number }> = [];
  for (const b of out) {
    if (left <= 0) break;
    if (b.qty <= 0) continue;
    const take = Math.min(b.qty, left);
    b.qty = roundQty(b.qty - take);
    left = roundQty(left - take);
    consumed.push({ expires_on: b.expires_on, qty: take });
  }
  // A spent lot is dropped rather than kept at zero: an empty row in the
  // drill-down is a thing the reader has to work out is not there.
  return { batches: out.filter((b) => b.qty > 0), consumed };
}

/**
 * Everything past its date, ended: every unit of every lot dated before
 * `today`. A lot dated today is still good today, and a lot with no date has no
 * claim on a warning, so both stay, as does any fresher lot.
 */
export function clearPastDate(
  batches: Batch[],
  today: string,
): { batches: Batch[]; cleared: Batch[]; units: number } {
  const past = (b: Batch) => b.qty > 0 && !!b.expires_on && b.expires_on < today;
  const cleared = sortBatches(batches).filter(past).map((b) => ({ ...b }));
  const kept = sortBatches(batches.filter((b) => !past(b)).map((b) => ({ ...b })));
  return { batches: kept, cleared, units: batchQty(cleared) };
}

/** Take `count` back off the lots that arrived last: what a cancelled
 *  purchase put there is the newest stock, so undoing it must not eat the
 *  older lot and leave the cancelled purchase's date on the item (#7877).
 *  A lot with no arrival date counts as oldest. Whole and part units alike. */
export function consumeNewest(batches: Batch[], count: number): Batch[] {
  let left = roundQty(Math.max(0, count));
  const out = batches.map((b) => ({ ...b }));
  const newestFirst = [...out].sort((a, b) => b.received_on.localeCompare(a.received_on) || (b.expires_on ? 0 : 1) - (a.expires_on ? 0 : 1) || a.expires_on.localeCompare(b.expires_on));
  for (const b of newestFirst) {
    if (left <= 0) break;
    if (b.qty <= 0) continue;
    const take = Math.min(b.qty, left);
    b.qty = roundQty(b.qty - take);
    left = roundQty(left - take);
  }
  return sortBatches(out.filter((b) => b.qty > 0));
}

/** Which lot a row named: the three things that make a lot itself. A date a
 *  record never had (a bare expiry date with no arrival) leaves received_on
 *  empty, and then only the other two decide. */
export interface LotPick {
  received_on?: string;
  expires_on?: string;
  lot?: string;
}

const isPick = (pick: LotPick | undefined): pick is LotPick => !!pick && !!(pick.received_on || pick.expires_on || pick.lot);

/** Does this lot answer to what the row named? */
export function lotIs(b: Batch, pick: LotPick): boolean {
  return (
    (!pick.received_on || b.received_on === pick.received_on) &&
    (!pick.expires_on || b.expires_on === pick.expires_on) &&
    (!pick.lot || (b.lot ?? "") === pick.lot.trim())
  );
}

/**
 * Eat one from the lot a row named, not from the oldest. A lot that is not
 * there any more (the row was stale) is refused rather than answered from
 * another lot: the person would see the wrong carton leave.
 */
export function consumeLot(
  batches: Batch[],
  pick: LotPick,
  count = 1,
): { batches: Batch[]; lot: Batch } | { refused: "no_such_lot" } {
  const out = sortBatches(batches).map((b) => ({ ...b }));
  const target = out.find((b) => b.qty > 0 && lotIs(b, pick));
  if (!target) return { refused: "no_such_lot" };
  const lot = { ...target };
  target.qty = roundQty(target.qty - Math.min(target.qty, roundQty(Math.max(0, count))));
  return { batches: out.filter((b) => b.qty > 0), lot };
}

/** The lot a request names, from its args; undefined when it names none. */
export function lotPickOf(args: { lot_received_on?: unknown; lot_expires_on?: unknown; lot_number?: unknown } | null | undefined): LotPick | undefined {
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const pick: LotPick = { received_on: text(args?.lot_received_on), expires_on: text(args?.lot_expires_on), lot: text(args?.lot_number) };
  return isPick(pick) ? pick : undefined;
}

/**
 * Take `count` out of these lots to move somewhere else, keeping what each
 * piece IS: its expiry, when it arrived, its lot number. The soonest-expiring
 * goes first, the same rule as eating one, so restocking a vehicle from the
 * closet sends out what would otherwise go off in the closet. A caller may
 * name a lot instead (by lot number or by expiry date); then only that lot is
 * taken from, and asking for more than it holds is refused, never quietly made
 * up from another lot.
 *
 * Stock with no lots (nothing dated) moves as a plain count: `moved` is empty
 * and the receiving end files it the way it files any undated arrival.
 */
export function takeLots(
  batches: Batch[],
  count: number,
  pick?: { lot?: string; expires_on?: string },
): { batches: Batch[]; moved: Batch[] } | { refused: "no_such_lot" | "lot_too_small"; have: number } {
  let left = roundQty(Math.max(0, count));
  const out = sortBatches(batches).map((b) => ({ ...b }));
  const matches = (b: Batch) =>
    (pick?.lot ? b.lot === pick.lot.trim() : true) && (pick?.expires_on ? b.expires_on === pick.expires_on : true);
  if (pick && (pick.lot || pick.expires_on)) {
    const chosen = out.filter(matches);
    const have = batchQty(chosen);
    if (!chosen.length) return { refused: "no_such_lot", have: 0 };
    if (have < left) return { refused: "lot_too_small", have };
  }
  const moved: Batch[] = [];
  for (const b of out) {
    if (left <= 0) break;
    if (b.qty <= 0) continue;
    if (pick && (pick.lot || pick.expires_on) && !matches(b)) continue;
    const take = Math.min(b.qty, left);
    b.qty = roundQty(b.qty - take);
    left = roundQty(left - take);
    moved.push({ received_on: b.received_on, expires_on: b.expires_on, qty: take, ...(b.lot ? { lot: b.lot } : {}) });
  }
  return { batches: out.filter((b) => b.qty > 0), moved };
}

/** Receive lots that came from somewhere else, each keeping its own dates and
 *  lot number; the same lot arriving twice is one lot. */
export function putLots(batches: Batch[], moved: Batch[]): Batch[] {
  let out = batches;
  for (const m of moved) {
    if (m.qty <= 0) continue;
    out = addBatch(out, { received_on: m.received_on, expires_on: m.expires_on, qty: m.qty, ...(m.lot ? { lot: m.lot } : {}) });
  }
  return out;
}

/** One lot's part of a change: the lot, and how much it grew (positive) or
 *  shrank (negative). The recorded line of a change to the lots; an Undo takes
 *  these back, so it never has to write an old array or work an amount out
 *  again. */
export interface LotChange {
  received_on: string;
  expires_on: string;
  lot?: string;
  qty: number;
}

const lotKey = (b: { received_on: string; expires_on: string; lot?: string }) => `${b.received_on}|${b.expires_on}|${b.lot ?? ""}`;

/** A record's fields for one made in its image (a split-off item): everything
 *  but the lots and the date they put on it. The new record is given the lots
 *  that move to it, never a copy of all of them. */
export function withoutLots(metadata: Record<string, unknown>, expiryField?: string | null): Record<string, unknown> {
  const rest = { ...metadata };
  delete rest.batches;
  delete rest.expires_on;
  if (expiryField) delete rest[expiryField];
  return rest;
}

/** What a change did to the lots, lot by lot. */
export function lotChanges(before: Batch[], after: Batch[]): LotChange[] {
  const net = new Map<string, LotChange>();
  const note = (b: Batch, sign: 1 | -1) => {
    const k = lotKey(b);
    const row = net.get(k) ?? { received_on: b.received_on, expires_on: b.expires_on, ...(b.lot ? { lot: b.lot } : {}), qty: 0 };
    row.qty = roundQty(row.qty + sign * b.qty);
    net.set(k, row);
  };
  for (const b of after) note(b, 1);
  for (const b of before) note(b, -1);
  return [...net.values()].filter((c) => c.qty !== 0);
}

/** The same change, taken back. */
export function reverseLotChanges(changes: readonly LotChange[]): LotChange[] {
  return changes.map((c) => ({ ...c, qty: roundQty(-c.qty) }));
}

/** Apply recorded lot changes to the lots as they stand now. A lot that grew
 *  is added; a lot that shrank is taken from the same lot, and what that lot
 *  no longer holds is taken from the newest stock, so the count still comes
 *  out right when someone else has used part of it since. */
export function applyLotChanges(batches: Batch[], changes: readonly LotChange[]): Batch[] {
  let out = batches.map((b) => ({ ...b }));
  let short = 0;
  for (const c of changes) {
    if (c.qty > 0) {
      out = addBatch(out, { received_on: c.received_on, expires_on: c.expires_on, qty: c.qty, ...(c.lot ? { lot: c.lot } : {}) });
      continue;
    }
    const want = roundQty(-c.qty);
    const mine = out.find((b) => lotKey(b) === lotKey(c));
    const take = mine ? Math.min(mine.qty, want) : 0;
    if (mine) mine.qty = roundQty(mine.qty - take);
    short = roundQty(short + want - take);
    out = out.filter((b) => b.qty > 0);
  }
  return short > 0 ? consumeNewest(out, short) : sortBatches(out);
}

/**
 * What an item with no batch history looks like as batches.
 *
 * Everything already in a workspace has a plain qty and maybe an expires_on and
 * has never heard of this. Rather than migrating them, read them as the one
 * batch they effectively are. So the feature works on existing data from the
 * first tap, and nothing needs backfilling.
 */
export function batchesFrom(
  metadata: Record<string, unknown> | null | undefined,
  qty: number,
  expiresOn: string | null | undefined,
): Batch[] {
  const raw = (metadata ?? {})["batches"];
  if (Array.isArray(raw)) {
    const parsed = raw
      .filter((b): b is Batch => !!b && typeof b === "object")
      .map((b) => {
        const lot = typeof (b as Batch).lot === "string" && (b as Batch).lot!.trim() ? (b as Batch).lot!.trim() : undefined;
        return {
          received_on: String((b as Batch).received_on ?? ""),
          expires_on: String((b as Batch).expires_on ?? ""),
          qty: roundQty(Number((b as Batch).qty ?? 0)),
          ...(lot ? { lot } : {}),
        };
      })
      // A lot number is a fact even without a date: a spool's batch has no
      // use-by, and dropping it lost every batch a box printed (#5764).
      .filter((b) => (b.expires_on || b.lot) && b.qty > 0);
    if (parsed.length > 0) return sortBatches(parsed);
  }
  // No batches recorded. An item with stock and a date is one lot; an item with
  // no date has nothing to track, and inventing one would put a fake deadline on
  // a jar of salt.
  if (qty > 0 && expiresOn) {
    // received_on is EMPTY, not a copy of the expiry. We do not know when this
    // arrived and inventing a date would make the drill-down state a fact
    // nobody recorded - "2 received 24 Aug" when 24 Aug is its use-by.
    return [{ received_on: "", expires_on: expiresOn, qty }];
  }
  return [];
}

/** The date `+` should stamp: today plus however long this keeps. Null when the
 *  item does not declare a shelf life, so nothing is invented. */
export function expiryFor(receivedOn: string, shelfLifeDays: number | null | undefined): string | null {
  return goodUntil(receivedOn, shelfLifeDays);
}

/** One line per lot, oldest first - what the drill-down shows. */
export function describeBatches(batches: Batch[], today: string): string[] {
  return sortBatches(batches.filter((b) => b.qty > 0)).map((b) => {
    const days = Math.round(
      (new Date(`${b.expires_on}T00:00:00Z`).getTime() - new Date(`${today}T00:00:00Z`).getTime()) /
        86_400_000,
    );
    const when =
      days < 0 ? `${-days}d past its date` : days === 0 ? "use by today" : `use by ${b.expires_on}`;
    const lot = b.lot ? `lot ${b.lot}, ` : "";
    return b.received_on
      ? `${b.qty} ${lot}received ${b.received_on}, ${when}`
      : `${b.qty} ${lot}already here, ${when}`;
  });
}

/**
 * The visible numbers this set of lots implies.
 *
 * THE INVARIANT LIVES HERE, in one function, because it was previously stated
 * only in a comment and maintained by nothing. Every existing qty write path
 * (use-one, adjust-stock, the restock wire, a scan add-qty) knows nothing about
 * batches, so the moment an item had them any of those would desync the visible
 * numbers from the lots underneath - the same "second write path skips the
 * shared step" shape that has already cost a ledger split across two entity
 * kinds and computed fields missing from a list route.
 *
 * Anything that writes batches calls this and writes what it returns. Anything
 * that writes qty WITHOUT going through batches is a desync, which
 * `batchesConsistent` detects.
 */
export function visibleFrom(batches: Batch[]): { qty: number; expires_on: string | null } {
  return { qty: batchQty(batches), expires_on: earliestExpiry(batches) };
}

/**
 * Have the visible numbers drifted from the lots?
 *
 * Returns null when consistent (or when there are no batches to be consistent
 * with), and a description of the drift when not. Used to decide whether the
 * lots can still be trusted: a qty changed behind their back means the batch
 * detail is stale, and stale lot dates are worse than none because they carry
 * the authority of looking precise.
 */
export function batchDrift(
  batches: Batch[],
  visibleQty: number,
): { expected: number; actual: number } | null {
  if (batches.length === 0) return null;
  const expected = batchQty(batches);
  return expected === roundQty(visibleQty) ? null : { expected, actual: visibleQty };
}

/**
 * Reconcile lots against a qty that changed elsewhere.
 *
 * A path that does not know about batches is allowed to exist - that is most of
 * inventory - so the lots have to be able to absorb its writes rather than
 * fight them. Fewer than expected: consume from the oldest, because whatever
 * happened, the oldest is what should have gone. More than expected: the extra
 * has no known arrival or shelf life, so it becomes a lot with no date rather
 * than inheriting someone else's deadline.
 */
export function reconcileToQty(batches: Batch[], visibleQty: number): Batch[] {
  const drift = batchDrift(batches, visibleQty);
  if (!drift) return batches;
  if (visibleQty <= 0) return [];
  if (drift.actual < drift.expected) {
    return consumeOldest(batches, roundQty(drift.expected - drift.actual)).batches;
  }
  const extra = roundQty(drift.actual - drift.expected);
  // Deliberately dateless. Inventing an expiry for stock that appeared by an
  // unknown route would put a confident deadline on something nobody recorded.
  return sortBatches([...batches, { received_on: "", expires_on: "", qty: extra }]);
}

/** The lots a record serves: what was recorded, and, once any of it carries
 *  a lot number, the rest of the count as one lot with none ("batch
 *  unknown"), so the lots always add up to what is there. Stock that never
 *  had a lot number serves what it always did. */
export function servedLots(metadata: Record<string, unknown> | null | undefined, qty: number, expiresOn: string | null | undefined): Batch[] {
  const lots = batchesFrom(metadata, qty, expiresOn);
  return lots.some((b) => b.lot) ? reconcileToQty(lots, qty) : lots;
}

/** Arriving stock with the lot numbers its boxes printed: one lot per number,
 *  received today, at most the delta between them. */
export interface ArrivingLot {
  lot: string;
  qty: number;
}

/** What a caller sent as lots, kept only where it makes sense: a number and a
 *  whole count above zero, never more between them than arrived. */
export function arrivingLotsOf(raw: unknown, delta: number): ArrivingLot[] {
  if (!Array.isArray(raw)) return [];
  const out: ArrivingLot[] = [];
  let left = Math.trunc(delta);
  for (const r of raw) {
    const lot = typeof (r as ArrivingLot)?.lot === "string" ? (r as ArrivingLot).lot.trim() : "";
    const qty = Math.trunc(Number((r as ArrivingLot)?.qty));
    if (!lot || !(qty > 0) || qty > left) continue;
    out.push({ lot, qty });
    left -= qty;
  }
  return out;
}
