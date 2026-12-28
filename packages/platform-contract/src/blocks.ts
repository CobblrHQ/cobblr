// "May this go on?": one question every module asks before it moves a thing,
// and one place the answers come from.
//
// A hold on a lot of coated parts has to stop three different acts in three
// different modules: taking the parts from stock (inventory), starting the
// job's next step (builds) and sending the order out (sales). None of them may
// import the module that keeps the holds, and a copy of the rule in each would
// drift. So a module that can stop a record registers a SOURCE, and a module
// about to act ASKS with the records it is about to touch. The asker never
// learns who said no, only the sentence to show the person.
//
// Asking fails closed: a source that throws makes the ask throw, so an act is
// never let through because the holds could not be read.

import type { CalendarSourceOwner } from "@cobblr/platform-contract/calendar";

/** What is about to happen.
 *  issue: stock leaves its record to be used, moved to another record or sent.
 *  start: the next step of a job begins, or a run of it is made.
 *  report: work done at a step of a job is counted (good, scrap, rework, time).
 *  ship: goods leave for a customer.
 *  measure: a gauge is used for an inspection result. */
export type BlockedAct = "issue" | "start" | "report" | "ship" | "measure";
export const BLOCKED_ACTS: readonly BlockedAct[] = ["issue", "start", "report", "ship", "measure"];

/** Whether a person may go on despite a block. false: never (a quality hold, a job a person stopped).
 *  "said_so": when the caller says it knows and the record keeps who did (a machine with a problem). */
export type BlockOverride = false | "said_so";

/** A ref whose id is not a uuid is not a record: it is ignored, never thrown at. */
export const isRecordId = (id: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export interface BlockRef {
  kind: string;
  id: string;
}

export interface RecordBlock {
  /** Which sort of stop this is: "on-hold", "machine-down", "stopped" or a module's own. */
  kind: string;
  /** The record that stops it, for a link: "quality:hold" and its id. */
  source: BlockRef;
  /** The record that is stopped. */
  on: BlockRef;
  acts: readonly BlockedAct[];
  /** How many of a stocked record are stopped; null for all of it (or, with
   *  `lot`, for all of that lot). */
  qty: number | null;
  /** The one lot that is stopped, by its lot number; null when it is not a lot. */
  lot: string | null;
  /** What the person reads: "On hold (HOLD-0004): film too thin." */
  sentence: string;
  /** Since when it stops this, an ISO time; null when the source does not know. */
  since: string | null;
  /** Who may lift it, in words: "An admin, or anyone granted Release a hold." */
  clearedBy: string;
  /** The action that lifts it ("quality:release-hold"), when a person can press one. */
  clearAction?: string | null;
  /** The arguments that action takes to lift this one (for example { hold: id }). */
  clearParams?: Record<string, unknown>;
  /** Default false: nobody goes on despite it. */
  mayOverride?: BlockOverride;
}

export interface BlockQuery {
  /** The act asked about, or none when a reader wants every stop on the record: a source then answers for every act. */
  act?: BlockedAct;
  refs: readonly BlockRef[];
  /** The caller's open transaction on the workspace database, when it has one:
   *  a source reads through it, so asking never takes a second connection. */
  db?: unknown;
}

export type BlockSource = (orgId: string, q: BlockQuery) => Promise<RecordBlock[]>;

export interface PlatformBlocks {
  /** Called by the owning module at load. A source is asked only in a
   *  workspace that has its module turned on. */
  registerSource(id: string, source: BlockSource, owner: CalendarSourceOwner): void;
  /** Everything that stops `act` on any of these records. Throws when a
   *  source could not answer ("Could not be checked: <source>"). */
  on(orgId: string, q: BlockQuery & { act: BlockedAct }): Promise<RecordBlock[]>;
  /** The same for a reader (a screen, the late-orders read) that wants every
   *  stop AND to be told which sources could not answer, and so never throws for one.
   *  Blocks of every act come back; each says which acts it shuts. */
  read(orgId: string, q: Omit<BlockQuery, "act">): Promise<BlockAnswer>;
}

/** A source that could not answer: what it would have said is not known. */
export interface BlockUnchecked {
  source: string;
  message: string;
}

export interface BlockAnswer {
  blocks: RecordBlock[];
  unchecked: BlockUnchecked[];
}

/** The words for sources that could not be asked. */
export function uncheckedSentence(u: readonly BlockUnchecked[]): string {
  return `Could not be checked: ${[...new Set(u.map((x) => x.source))].join(", ")} (${u.map((x) => x.message).join("; ")}). It did not go ahead, because what stops it could not be read.`;
}

/** What an act does with the stops on it. A block that says "said_so" lets the caller go on when it says it
 *  knows (`knowing`); those it went past come back in `knew`, and the CALLER records each one on its own cause
 *  (`source`), so the record says who went on despite it. Anything else,
 *  and a source that could not be read, is never gone past. */
export function blockDecision(answer: BlockAnswer, o: { act: BlockedAct; knowing: boolean }): { refusal: string | null; knew: RecordBlock[] } {
  const shut = answer.blocks.filter((b) => b.acts.includes(o.act));
  const fixed = shut.filter((b) => (b.mayOverride ?? false) !== "said_so");
  if (fixed.length) return { refusal: fixed.map((b) => b.sentence).join(" "), knew: [] };
  if (answer.unchecked.length) return { refusal: uncheckedSentence(answer.unchecked), knew: [] };
  if (shut.length && !o.knowing) return { refusal: `${shut.map((b) => b.sentence).join(" ")} Go on only if you know about it.`, knew: [] };
  return { refusal: null, knew: shut };
}

/** The first block on the whole of a record: not a count, not a lot. */
export function wholeBlock(blocks: readonly RecordBlock[]): RecordBlock | null {
  return blocks.find((b) => b.qty === null && b.lot === null) ?? null;
}

export interface StockedCount {
  name: string;
  /** On the record now, before anything is taken. */
  counted: number;
  /** How many of a lot the record holds; null when the record knows no such lot. */
  lotQty?: (lot: string) => number | null;
}

/** How many of a stocked record are stopped, never more than it has. A lot the
 *  record does not know stops all of it: a mistyped lot number must not turn a
 *  hold into nothing. Without `lotQty` a lot with no count is left out, for a
 *  caller that cannot see lots and asks the stock's owner anyway. */
export function blockedCount(blocks: readonly RecordBlock[], stock: StockedCount): number {
  if (wholeBlock(blocks)) return stock.counted;
  let held = 0;
  // Two blocks on one lot stop the same units, not twice as many.
  const lots = new Map<string, number>();
  for (const b of blocks) {
    if (b.lot === null) {
      held += b.qty ?? 0;
      continue;
    }
    const inLot = stock.lotQty ? stock.lotQty(b.lot) : (b.qty ?? 0);
    if (inLot === null) return stock.counted;
    lots.set(b.lot, Math.min(inLot, b.qty === null ? inLot : (lots.get(b.lot) ?? 0) + b.qty));
  }
  for (const n of lots.values()) held += n;
  return Math.min(stock.counted, held);
}

const tidy = (n: number) => String(Math.round(n * 1e6) / 1e6);

/** Why `take` cannot leave a stocked record, or null when enough of it is free. */
export function stockRefusal(blocks: readonly RecordBlock[], stock: StockedCount, take: number): string | null {
  if (!blocks.length) return null;
  const whole = wholeBlock(blocks);
  if (whole) return `${stock.name}: ${whole.sentence}`;
  const free = stock.counted - blockedCount(blocks, stock);
  if (take <= free + 1e-9) return null;
  return `${stock.name}: ${free <= 0 ? "none of it is free" : `only ${tidy(free)} of ${tidy(stock.counted)} is free`}. ${blocks[0]!.sentence}`;
}
