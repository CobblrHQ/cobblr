// May an assistant take back a record without asking (#10085)? It may only when
// removing it cannot take anything a person had, touched or relies on. Every
// condition is judged from what the server holds, and one that cannot be read
// counts as failed. No database here: take-back.ts gathers the facts.

/** How long a record stays the maker's to take back. */
export const TAKE_BACK_MS = 24 * 60 * 60_000;
/** The engine's own writes of the same intake (picture, guessed fields). */
export const INTAKE_MS = 10 * 60_000;
/** A row's stamp and its history line are written a moment apart. */
const STAMP_SLACK_MS = 10_000;

export interface HistoryLine {
  action: string;
  auth_method: string;
  api_token_id: string | null;
  at: number;
}

export interface TakeBackFacts {
  /** The token or connection asking; null when the request has none. */
  tokenId: string | null;
  /** Every history line of the record, oldest first. */
  lines: HistoryLine[];
  /** The record's own last-written stamp, null when it has none. */
  touchedAt: number | null;
  /** What else holds its id, in words; null when that could not be read. */
  dependsOn: string[] | null;
  /** The records inside it, by name. Each is taken back on its own first. */
  inside?: string[];
  now: number;
}

/** Why this is not the caller's to take back, or null. */
export function takeBackRefusal(f: TakeBackFacts): string | null {
  if (!f.tokenId) return "there is no token or connection to match it against who made it";
  const made = f.lines.find((l) => l.action === "created" || l.action.endsWith("_created"));
  if (!made) return "who made it could not be read";
  if (made.api_token_id !== f.tokenId) return "another connection or a person made it";
  if (!(f.now - made.at < TAKE_BACK_MS)) return "it is more than 24 hours old";
  const theirs = f.lines.find((l) => l.api_token_id !== f.tokenId && !(l.auth_method === "system" && l.at - made.at <= INTAKE_MS));
  if (theirs) return "someone else has changed it since it was made";
  const lastOwn = Math.max(...f.lines.map((l) => l.at));
  if (f.touchedAt === null) return "whether it changed since could not be read";
  if (f.touchedAt > lastOwn + STAMP_SLACK_MS) return "it has changed since, and its history does not say by whom";
  if (f.dependsOn === null) return "what depends on it could not be read";
  if (f.inside?.length) return `${f.inside.slice(0, 3).join(", ")}${f.inside.length > 3 ? " and more" : ""} ${f.inside.length > 1 ? "are" : "is"} inside it: take that back first`;
  if (f.dependsOn.length) return `something depends on it (${f.dependsOn.slice(0, 3).join(", ")})`;
  return null;
}

/** The record a row is judged against, and the end of its making. */
export interface Made { id: string; until: number }

const writtenWithIt = (at: unknown, until: number): boolean => at != null && new Date(at as string).getTime() <= until;

const untold = (r: Record<string, unknown>): boolean => Number(r.told_seq) === 0 && Array.isArray(r.completed) && r.completed.length === 0;

/** Rows Cobblr writes by itself, never because a person or an assistant asked:
 *  the only ones that do not hold a record. `asMade` is false once a row is no
 *  longer what Cobblr wrote. */
export const MADE_BY_THE_SYSTEM: Array<{ table: string; why: string; asMade: (row: Record<string, unknown>, made: Made) => boolean }> = [
  {
    table: "inventory_stock",
    why: "the database adds it for a sheet material as the part is written",
    asMade: (r) => {
      const config = (r.config ?? {}) as Record<string, unknown>;
      return Number(r.used) === 0 && Number(r.revision) === 0 && config.shape === "sheet" && config.low_threshold === 0 && Object.keys(config).length === 2;
    },
  },
  {
    table: "inventory_parts_searchtext",
    why: "the database's own copy of the part's words, for search",
    asMade: (r, made) => r.part_id === made.id,
  },
  {
    table: "core_placement_placements",
    why: "the database files a thing made with a place into that place",
    asMade: (r, made) => r.containee_id === made.id && writtenWithIt(r.placed_at, made.until),
  },
  {
    table: "core_placement_sync_drift",
    why: "a log of who wrote a location, which nothing reads back into a record",
    asMade: () => true,
  },
  {
    table: "sales_money_outbox",
    why: "a mark that the books have an order's money still to hear about; once they were told, they hold it",
    asMade: untold,
  },
  {
    table: "builds_cost_outbox",
    why: "a mark that the books have a build's cost still to hear about; once they were told, they hold it",
    asMade: untold,
  },
];

/** Every meta table that points at a record: the store it is compared under and
 *  what is said when it holds one. `idCol` names the record for a table the
 *  move's list (instance-move.ts) does not carry. */
export const HOLDS_A_RECORD: Record<string, { store: string; words: string; idCol?: string }> = {
  entity_pairings: { store: "links", words: "a link to another record" },
  core_labels_qr_tokens: { store: "label codes", words: "a label was made for it" },
  outbound_email_log: { store: "emails", words: "an email was sent about it" },
  share_suggestions: { store: "shares", words: "it has been shared" },
  vault_files: { store: "kept files", words: "a file in the vault belongs to it", idCol: "record_id" },
  external_message_log: { store: "messages", words: "a message is logged against it", idCol: "record_id" },
};
export const DOES_NOT_HOLD: Record<string, string> = {
  activity_log: "the record's history, judged line by line",
  notifications: "a message about the record: nothing is lost with it",
  tidy_suppressions: "a person asked not to be told to tidy it: nothing is lost with it",
};

/** What the delete took besides the record itself, by name, read from the copy
 *  it kept: the live tables are empty of it by then. */
export function wentWithIt(made: Made, kept: { image?: unknown; details?: unknown; related?: unknown }): string[] {
  const parsed = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
  type Row = Record<string, unknown>;
  type Ref = { id?: string; kind?: string };
  const named = (row: Row, table: string) => String(row.name ?? row.title ?? table.replace(/_/g, " "));
  const out: string[] = [];
  const place = parsed<{ rows?: unknown; placements?: unknown } | null>(kept.details);
  for (const row of parsed<Row[] | undefined>(place?.rows) ?? []) if (row.id !== made.id) out.push(named(row, "a place"));
  for (const p of parsed<Array<{ containee: Ref }> | undefined>(place?.placements) ?? []) if (p.containee.id !== made.id) out.push("something filed in it");
  const related = parsed<{ writer?: { rows?: Array<{ table: string; row: Row }>; cleared?: Array<{ table: string; row: Row }> }; participants?: Record<string, unknown> } | undefined>(kept.related);
  for (const { table, row } of [...(related?.writer?.rows ?? []), ...(related?.writer?.cleared ?? [])]) {
    if (!MADE_BY_THE_SYSTEM.some((m) => m.table === table && m.asMade(row, made))) out.push(named(row, table));
  }
  for (const p of (related?.participants?.["platform.placements"] as Array<{ container: Ref }> | undefined) ?? []) if (p.container.id === made.id) out.push("something placed in it");
  return [...new Set(out)];
}

/** What hangs on a record, by the store that says so ("links", "placements"). */
export type Hanging = Record<string, string[]>;

export interface AfterDelete {
  /** The record's history lines when it was judged, and now. */
  before: { lines: HistoryLine[]; stamp: number | null; hanging: Hanging };
  lines: HistoryLine[];
  /** The stamp on the row the delete kept. */
  stamp: number | null;
  hanging: Hanging;
  tokenId: string;
  /** What the delete took with the record (wentWithIt). */
  took?: string[];
}

/** The delete and the judgement are not one step: why the record must be put
 *  back, when something happened to it in between. */
export function appearedMeanwhile(a: AfterDelete): string | null {
  if (a.took?.length) return `${a.took.slice(0, 3).join(", ")} was added to it while it was being removed`;
  const theirs = (lines: HistoryLine[]) => lines.filter((l) => l.api_token_id !== a.tokenId && !/(^|_)deleted$/.test(l.action)).length;
  if (theirs(a.lines) > theirs(a.before.lines)) return "someone changed it while it was being removed";
  if (a.stamp === null || a.stamp !== a.before.stamp) return "it changed while it was being removed";
  for (const [store, ids] of Object.entries(a.hanging)) {
    if (ids.some((id) => !a.before.hanging[store]?.includes(id))) return `it is in use now (${store})`;
  }
  return null;
}
