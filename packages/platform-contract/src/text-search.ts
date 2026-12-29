import { type Measure, measurePaths, measureTokens } from "@cobblr/platform-contract/measure";
import { foldForSearch } from "@cobblr/platform-contract/search-text";

// ── text search over a list's columns ─────────────────────────────────────
// Lives here rather than in its own file: the contract is loaded buildless by
// node at boot (lint:node-resolves), which does not rewrite a "./x.js"
// re-export the way tsc and tsx do.
// One meaning for `q` on a list: "any text this record carries contains it".
//
// Every module used to hand-roll the where clause, and each one chose its own
// columns: machines matched the name only, sales matched the name only, tags
// the name, purchase lines the description. To a person "the Bambu one" is a
// manufacturer and "my deltas" is a type, and to the assistant `q` is a text
// search, so a name-only resolver answered "you have no Bambu" about a
// workspace with one (2026-08-27). The clause is the same in every module;
// only the column list differs, and that is all a resolver should have to say.
//
// Structurally typed on purpose: this package has no kysely dependency, and a
// resolver hands in its own `eb`. The shape used here (`eb(lhs, op, rhs)`,
// `eb.fn`, `eb.or`, `eb.cast`) is Kysely's expression builder from 0.26 on.

/** The slice of Kysely's ExpressionBuilder this helper needs.
 *
 *  Typed with `any` on purpose: the real builder's parameters are
 *  ReferenceExpression<DB, TB> for the caller's own tables, which this package
 *  cannot name without depending on kysely and on every module's schema. The
 *  caller's `eb` is fully typed at the call site; this interface only has to
 *  accept it, and the SQL it produces is what the api tests check. */
export interface LikeFnModule {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (name: "lower" | "translate" | "replace" | "regexp_replace" | "pg_catalog.normalize" | "jsonb_path_exists" | "jsonb_path_query_array", args: any[]): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  coalesce(...args: any[]): any;
  /** `any(array)` (Kysely's builder has it; a hand-written fake may not, and
   *  then each pattern is its own compare). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  any?(arg: any): any;
}
export interface LikeBuilder {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (lhs: any, op: "like", rhs: any): any;
  fn: LikeFnModule;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  or(exprs: any[]): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cast(expr: any, to: "text"): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  val(value: any): any;
  /** Every one of these (Kysely's builder has it; a hand-written fake may
   *  not, and then a search runs without reading values). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  and?(exprs: any[]): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  not?(expr: any): any;
}

/** The column names the caller's Kysely expression builder accepts: its
 *  `ref()` parameter, i.e. the columns of the table(s) being queried. A name
 *  the table does not have is a TYPE error here, not a `column "…" does not
 *  exist` in production. That is how a search on orders named `description`
 *  and a search on projects named `title` shipped and failed every search on
 *  every surface for weeks (#3824): these lists used to be plain strings.
 *  A builder with no `ref` (a hand-written fake) falls back to string. */
export type ColumnOf<EB> = EB extends { ref: (reference: infer R) => unknown } ? Extract<R, string> : string;

export interface TextSearchColumns<EB = unknown> {
  /** Plain text columns. A NULL never matches and never breaks the OR. */
  text: readonly ColumnOf<EB>[];
  /** jsonb columns searched as text (custom fields live in `metadata`). */
  json?: readonly ColumnOf<EB>[];
  /** A jsonb array of the record's measured values read off its text
   *  (`measureReadings`), so a value still typed as text is found by value. */
  readings?: ColumnOf<EB>;
  /** Picks, from an index, the rows that could match: given each typed word's spellings as like patterns
   *  (every word, any of its spellings), returns a condition true of every row the exact match finds. It
   *  is ANDed with the exact search, so the index picks the rows and the exact match checks them, instead
   *  of folding every row (PERF-02). What it reads (inventory's `inventory_parts_searchtext`) holds every
   *  searched column folded, then the same with spaces and hyphens taken out; it may hold more than the
   *  asker may read, because it only narrows and the exact match decides. Never select it, and never put
   *  a secret value in it. */
  narrow?: (words: string[][]) => unknown;
  /** The fields the asker may not read (a field read scope they lack): never
   *  matched, as a column or as a key of a json column, so a search is not a
   *  way to learn what they hold (#7838). Required, so no search forgets it:
   *  a resolver passes its query's `unreadable`, and `undefined` is only for
   *  a read the system makes for itself. */
  unreadable: ReadonlySet<string> | undefined;
}

/** The jsonpath to a json column's values the asker may read: every value,
 *  or every value under a key they may read. */
export function readableValuesPath(unreadable: ReadonlySet<string> | undefined): string {
  if (!unreadable?.size) return "$.*";
  return `$.keyvalue() ? (${[...unreadable].map((k) => `@.key != ${JSON.stringify(k)}`).join(" && ")}).value`;
}

const bare = (column: string) => column.slice(column.lastIndexOf(".") + 1);

/** Where the kernel leaves, on a module route's request, the fields its
 *  reader may not read (the field-scope middleware sets it before the
 *  module's router runs). */
export const UNREADABLE_FIELDS = Symbol.for("cobblr.unreadable-fields");

/** The fields this request's reader may not read, for a module route that
 *  searches its own rows: pass it to textSearchWhere as `unreadable`. */
export function unreadableFieldsOf(req: object): ReadonlySet<string> | undefined {
  return (req as Record<symbol, ReadonlySet<string> | undefined>)[UNREADABLE_FIELDS];
}

/** A set of column names checked against a table's row type, for the lists a
 *  resolver keeps at module scope (what may be sorted by, filtered on,
 *  compared). `columnSet<PurchasesDB["purchases_orders"]>()(["ordered_at"])`:
 *  a column the row type does not have fails typecheck (#3824). */
export function columnSet<Row>() {
  return <C extends keyof Row & string>(columns: readonly C[]): ReadonlySet<string> => new Set<string>(columns);
}

/** What a person typed, made literal inside a LIKE pattern: `%` and `_` are
 *  wildcards to Postgres and a backslash is its escape, so "50%" matched every value
 *  holding "50" and "a_b" matched "axb". A pattern built from a person's text
 *  goes through here (lint:like-needles-are-escaped). */
export function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** The needle a person typed, as the like pattern every resolver uses:
 *  lower-cased, escaped, and matched anywhere. */
export function likeNeedle(q: string): string {
  return `%${likeEscape(q.toLowerCase())}%`;
}

/** The needle as textSearchWhere matches it: folded the way foldForSearch
 *  folds (no case, no accents), escaped, and matched anywhere. */
export function foldedNeedle(q: string): string {
  return `%${likeEscape(foldForSearch(q))}%`;
}

// ── the same fold, in the database ─────────────────────────────────────────
// "creme" has to find "Crème brûlée" on the server too: the search page, a
// module's list and Cobb's search_records all ask textSearchWhere, and a
// lowercased compare found nothing there. foldForSearch is lowercase, NFKD,
// combining marks (U+0300 to U+036F) gone, then a few letters spelled out;
// the SQL takes the same steps with what Postgres has built in, no extension:
// lower, normalize(…, NFKD) (called as pg_catalog.normalize, since the bare
// keyword takes no parameter), regexp_replace of the marks, then translate
// for the letters that spell as one and replace for the ones that spell as
// two. The letters come from foldForSearch itself, and
// a-search-folds-accents-the-way-a-page-does.test.ts holds the two to the
// same answer letter by letter.

/** Letters NFKD leaves whole, which foldForSearch spells out. */
export const SPELLED_LETTERS = "ßæœøłđðþı";
const MARKS = `[${String.fromCharCode(0x300)}-${String.fromCharCode(0x36f)}]`;
const spelled = [...SPELLED_LETTERS].map((c) => [c, foldForSearch(c)] as const);
const ONE = spelled.filter(([, to]) => to.length === 1);
const TWO = spelled.filter(([, to]) => to.length > 1);

/** A text expression folded the way foldForSearch folds a string. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function foldedSql<EB extends LikeBuilder>(eb: EB, expr: any): any {
  const unmarked = eb.fn("regexp_replace", [eb.fn("pg_catalog.normalize", [eb.fn("lower", [expr]), eb.val("NFKD")]), eb.val(MARKS), eb.val(""), eb.val("g")]);
  const one = eb.fn("translate", [unmarked, eb.val(ONE.map(([c]) => c).join("")), eb.val(ONE.map(([, to]) => to).join(""))]);
  return TWO.reduce((e, [c, to]) => eb.fn("replace", [e, eb.val(c), eb.val(to)]), one);
}

/**
 * The where-expression for `q` over the listed columns, or null when `q` is
 * empty (so a resolver can write `const w = textSearchWhere(...); if (w) query =
 * query.where(w)`). Case-insensitive, substring, every column OR-ed.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function textSearchWhere<EB extends LikeBuilder>(eb: EB, q: string | undefined, columns: TextSearchColumns<EB>): any {
  const needle = (q ?? "").trim();
  if (!needle) return null;
  const empty = eb.val("");
  const hidden = columns.unreadable;
  const text = columns.text.filter((c: string) => !hidden?.has(bare(c)));
  // Readings are read off the record's text: with a column of it hidden, they
  // could say what that column holds.
  const readings = text.length === columns.text.length ? columns.readings : undefined;
  const values = readableValuesPath(hidden);
  // Both sides folded (foldedSql, foldedNeedle): "creme" finds "Crème".
  const anywhereLike = (like: unknown): any[] => [
      ...text.map((c: string) => eb(foldedSql(eb, eb.fn.coalesce(c, empty)), "like", like)),
      ...(columns.json ?? []).map((c: string) => eb(foldedSql(eb, eb.cast(eb.fn("jsonb_path_query_array", [c, eb.val(`${values} ? (!exists(@.__cobblr_secret))`)]), "text")), "like", like)),
  ];
  // A long word typed joined ("screwdriver", "allenkeyset") also matches text
  // with its spaces and hyphens taken out, so "Screw driver" and "Allen key
  // set" are found, beside an exact hit too: the bits matched "screwdriver"
  // exactly and the screw driver was never shown (#9644). Text columns only,
  // already without the ones this reader may not read; the person's own % _
  // and \ stay literal (likeNeedle).
  // A word typed with a hyphen ("screw-driver") is compared with it taken
  // out too, so it finds "Screwdriver" as well as "Screw driver".
  const joinedLike = (word: string): any[] => {
    const joined = word.replace(/-/g, "");
    return joined.length >= JOINED_WORD_MIN && !/\s/.test(joined)
      ? text.map((c: string) => eb(eb.fn("translate", [foldedSql(eb, eb.fn.coalesce(c, empty)), eb.val(" -"), empty]), "like", foldedNeedle(joined)))
      : [];
  };
  const anywhere = (word: string): any[] => [...anywhereLike(foldedNeedle(word)), ...joinedLike(word)];
  // The index's own narrowing, true of every row the exact match finds: each word as typed, or, when the
  // exact match also reads it joined (joinedLike), the joined word. Only on the plain path: a value
  // search or a near-words search reads other things.
  const narrowed = (words: string[], exact: any): any => {
    if (!columns.narrow || !eb.and) return exact;
    const spellings = words.map((word) => {
      const joined = word.replace(/-/g, "");
      const readsJoined = joined.length >= JOINED_WORD_MIN && !/\s/.test(joined);
      return readsJoined && joined !== word ? [foldedNeedle(word), foldedNeedle(joined)] : [foldedNeedle(word)];
    });
    return eb.and([columns.narrow(spellings), exact]);
  };
  // Asked again because the exact search found nothing (#9624): every word
  // somewhere on the record, each long one by any spelling one edit away.
  if (nearWordsNow()) {
    // Each column folded once per word and held to all of its patterns
    // (like any): folding it again for each of up to 64 patterns made this
    // ask nine times slower than an unfolded one.
    const per = nearQueryPatterns(needle).map((patterns) =>
      eb.or(patterns.length > 1 && eb.fn.any ? anywhereLike(eb.fn.any(eb.val(patterns))) : patterns.flatMap((p) => anywhereLike(p))));
    if (!text.length && !(columns.json ?? []).length) return eb.val(false);
    return per.length === 1 || !eb.and ? per[0] : eb.and(per);
  }
  const exprs = anywhere(needle);
  if (exprs.length === 0) return eb.val(false);
  const hasValues = !!(columns.json?.length || readings);
  const read = hasValues && eb.and && eb.not ? measureTokens(needle) : null;
  if (!read) {
    // Every word somewhere on the record, in any order: as one phrase, "M3
    // bolts" found nothing in a workspace of "M3 x 10 bolts" (#8866).
    const words = needle.split(/\s+/).filter(Boolean);
    if (words.length < 2 || !eb.and) return narrowed([needle], eb.or(exprs));
    return narrowed(words, eb.and(words.map((w) => eb.or(anywhere(w)))));
  }
  return valueSearchWhere(eb, read, {
    text: anywhere,
    fields: (columns.json ?? []) as readonly string[],
    readings: readings as string | undefined,
    unreadable: hidden,
  });
}

/**
 * A search that names values ("10k", "100 nF 16V ceramic"): every word has to
 * be found somewhere, and each VALUE is found by value (±1%, in its unit) in a
 * measure field or a reading, or else as text, but never as the text of a
 * record that holds that number in another unit. So 4k7 finds the resistor
 * typed "4.7 kΩ" and 10k never finds the 10 kHz crystal, even one titled
 * "10kHz". `text` is the caller's own text match for one word.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function valueSearchWhere<EB extends LikeBuilder>(
  eb: EB,
  read: NonNullable<ReturnType<typeof measureTokens>>,
  opts: { text: (word: string) => any[]; fields?: readonly string[]; readings?: string; unreadable?: ReadonlySet<string> },
): any {
  const at = (column: string, path: string, vars: string) =>
    // Untyped parameters: Postgres reads them as jsonpath and jsonb from the
    // function's own signature.
    eb.fn("jsonb_path_exists", [column, eb.val(path), eb.val(vars)]);
  const holds = (m: Measure, which: "same" | "other"): any[] => {
    const paths = measurePaths(m);
    const p = paths[which];
    if (!p) return [];
    // Only the values under keys the asker may read.
    const fields = p.fields.replace(/^\$\.\*/, readableValuesPath(opts.unreadable));
    return [
      ...(opts.fields ?? []).map((c) => at(c, fields, paths.vars)),
      ...(opts.readings ? [at(opts.readings, p.readings, paths.vars)] : []),
    ];
  };
  const every = [
    ...read.words.map((w) => eb.or(opts.text(w))),
    ...read.values.map((v) => {
      const asText = eb.or(opts.text(v.text));
      const elsewhere = holds(v.measure, "other");
      return eb.or([...holds(v.measure, "same"), elsewhere.length ? eb.and!([asText, eb.not!(eb.or(elsewhere))]) : asText]);
    }),
  ];
  return eb.and!(every);
}

// ── near words: a mistyped word still finds the thing (#9624) ─────────────
// "hex blot" found nothing in a workspace holding "Hex bolt M5 x 20", and a
// person told there is nothing buys another box. When a search finds nothing,
// the search route asks again with each long word widened to every spelling
// one edit away: two letters swapped, one wrong, one too many, one too few. Each
// is a plain LIKE pattern (`_` is one character), so it needs nothing from
// the database but what an exact search already uses.

let nearWordsSource: () => boolean = () => false;

/** Whether this search is asking again for near words. The api registers
 *  where that is read (a request-local flag set by entities.list when the
 *  search route asks with `near`), so no resolver has to pass it along. */
export function setNearWordsSource(source: () => boolean): void {
  nearWordsSource = source;
}
function nearWordsNow(): boolean {
  return nearWordsSource();
}

/** Only a word this long is also matched joined up (spaces and hyphens
 *  taken out of the text): a short one ("tape") would join two words by
 *  accident. */
export const JOINED_WORD_MIN = 6;

/** Only a word this long is widened: a short word one edit away from
 *  everything ("cat": bat, cut, at) would match noise, not a typo. */
export const NEAR_WORD_MIN = 4;
/** Only this many words of a query are widened, the longest first. */
export const NEAR_WORDS_MAX = 2;
/** And never more patterns than this for one query, across its words. */
export const NEAR_PATTERNS_MAX = 64;

/** Every LIKE pattern one edit from `word`, the person's own `%`, `_` and
 *  `\` made literal so only these wildcards are wildcards. Folded (foldForSearch), and
 *  matched anywhere (`%…%`). The word itself is first. */
export function nearWordPatterns(word: string): string[] {
  const chars = [...foldForSearch(word)];
  const lit = (cs: readonly string[]) => cs.map((c) => likeEscape(c)).join("");
  const out = new Set<string>([lit(chars)]);
  if (chars.length >= NEAR_WORD_MIN) {
    for (let i = 0; i < chars.length; i++) {
      // One typed too many: "boolt" for "bolt".
      out.add(lit([...chars.slice(0, i), ...chars.slice(i + 1)]));
      // One wrong: "bilt" for "bolt", as "b_lt".
      out.add(`${lit(chars.slice(0, i))}_${lit(chars.slice(i + 1))}`);
      // Two swapped: "bolt" for "blot".
      if (i + 1 < chars.length && chars[i] !== chars[i + 1]) out.add(lit([...chars.slice(0, i), chars[i + 1]!, chars[i]!, ...chars.slice(i + 2)]));
    }
    // One typed too few, anywhere: "washr" for "washer", as "wash_r".
    for (let i = 0; i <= chars.length; i++) out.add(`${lit(chars.slice(0, i))}_${lit(chars.slice(i))}`);
  }
  // LIKE-OK: every piece of p went through likeEscape (lit); its only bare `_` are the widening's own.
  return [...out].map((p) => `%${p}%`);
}

/** A query's words, each with the patterns that find it: the longest
 *  NEAR_WORDS_MAX words widened, the rest exact, and never more than
 *  NEAR_PATTERNS_MAX patterns in all. */
export function nearQueryPatterns(q: string): string[][] {
  const words = q.trim().split(/\s+/).filter(Boolean);
  const widened = new Set([...words].sort((a, b) => b.length - a.length).slice(0, NEAR_WORDS_MAX));
  let budget = NEAR_PATTERNS_MAX;
  return words.map((w) => {
    const all = widened.has(w) ? nearWordPatterns(w) : [foldedNeedle(w)];
    const take = all.slice(0, Math.max(1, budget));
    budget -= take.length;
    return take;
  });
}
