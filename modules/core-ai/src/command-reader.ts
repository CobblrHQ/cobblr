// How a command with no AI reads the workspace: whole lists, or it says so.
//
// A list tool hands over a page at a time (50 records) and says in a note that
// there are more. The commands read the page and not the note, so "delete
// duplicates" over 300 parts compared the first 50 and offered that as the
// answer (#10309). Every list a command reads comes through here now: page by
// page, through the asker's own access, to the end or to a stated ceiling. A
// list that was not finished has another shape (ListRead), so a command can't
// take it for a whole one, and the reader keeps what it did not finish, so the
// offer says it whether or not the command remembered to.

import type { CommandKind, CommandReader, ListRead } from "@cobblr/platform-contract/module-commands";
import { countOf, pluralise } from "@cobblr/platform-contract/plural";
import { KINDS_AS_THEIR_READER, fetchKinds, getTool, type KindRec, type WorkspaceApi } from "@cobblr/workspace-tools";

/** Records asked for at a time: what list_records gives at most. */
export const LIST_PAGE = 50;
/** Where a command stops reading one list. A plan is worked out while a person
 *  waits, so a list past this is said to be unfinished rather than read on. */
export const LIST_CEILING = 2000;

/** A list a command did not get to the end of, as a sentence names it. */
export interface Unfinished {
  /** "parts", or "records" for a list with a name of its own. */
  things: { singular: string; plural: string };
  /** The list's own name, when it has one. */
  list?: string;
  read: number;
  /** How many there are, when the workspace says. */
  total?: number;
  /** True when a page could not be read; false when the ceiling was met. */
  failed: boolean;
}

export interface WorkspaceReader extends CommandReader {
  /** Every list asked for so far that was not read to its end. */
  unfinished(): readonly Unfinished[];
  /** None when they could not be read, which is then in `unfinished`: a
   *  workspace that did not answer is not one with nothing in it. */
  kinds(): Promise<KindRec[]>;
}

interface Page {
  items: unknown[];
  /** Where the next page starts, or null on the last one. */
  next: string | null;
  total?: number;
}

const idOf = (rec: unknown): string | null => {
  const id = (rec as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : null;
};

/** Every page, in order, until the last one, the ceiling, or a page that could
 *  not be read. Null when not even the first could.
 *
 *  A record is kept once. The pages are counted from the top, so one added
 *  while they are read pushes another onto the next page: read twice, it would
 *  be its own duplicate, and the offer would delete it. One taken away does the
 *  opposite: the next page starts one too far on, and a record is never seen.
 *  `counted` says the pages are counted that way; ones that start after the
 *  last record can't slip, and may show a card again for another of its rows. */
export async function readPages(page: (cursor: string | null, limit: number) => Promise<Page | null>, counted: boolean): Promise<ListRead | null> {
  const items: unknown[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  let cursor: string | null = null;
  let repeated = false;
  let shrank = false;
  let pages = 0;
  const partly = (failed: boolean): ListRead => ({ whole: false, some: items, failed, ...(total !== undefined ? { total } : {}) });
  for (;;) {
    const p: Page | null = await page(cursor, Math.min(LIST_PAGE, LIST_CEILING - items.length)).catch(() => null);
    if (!p) return cursor === null ? null : partly(true);
    if (total !== undefined && p.total !== undefined && p.total < total) shrank = true;
    total = p.total ?? total;
    const before = items.length;
    for (const rec of p.items) {
      const id = idOf(rec);
      if (id !== null) {
        if (seen.has(id)) {
          repeated = true;
          continue;
        }
        seen.add(id);
      }
      items.push(rec);
    }
    if (p.next === null) {
      // One read twice, or a list grown shorter, means one may have slipped
      // past unread.
      const slipped = counted && (shrank || (repeated && !(total !== undefined && items.length >= total)));
      return slipped ? partly(false) : { whole: true, items };
    }
    // A page with nothing new on it is a list that is not moving on, unless it
    // is one that may show a card again and says a next page of its own. Pages
    // are counted too: a filter judged after the read hands over nearly empty
    // ones.
    const stuck = items.length === before && (counted || p.next === cursor);
    if (stuck || items.length >= LIST_CEILING || ++pages >= LIST_CEILING / LIST_PAGE) return partly(false);
    cursor = p.next;
  }
}

/** The same api, asking once for the kinds: list_records reads them for every
 *  page it hands over, and they do not change between two pages. */
function askingKindsOnce(wsApi: WorkspaceApi): WorkspaceApi {
  let kinds: ReturnType<WorkspaceApi["request"]> | undefined;
  return {
    ...wsApi,
    request: (method, path, body, opts) =>
      method === "GET" && path === KINDS_AS_THEIR_READER ? (kinds ??= wsApi.request(method, path)) : wsApi.request(method, path, body, opts),
  };
}

const thingsCalled = (singular: string): Unfinished["things"] => ({ singular, plural: pluralise(singular) });

function namedAs(id: string, kind: (CommandKind & { display_name_plural?: string | null }) | undefined): Pick<Unfinished, "things" | "list"> {
  if (kind?.instance_name) return { things: thingsCalled("record"), list: kind.display_name ?? kind.instance_name };
  const singular = (kind?.display_name ?? id.split(":").pop() ?? "record").toLowerCase();
  return { things: { singular, plural: (kind?.display_name_plural ?? pluralise(singular)).toLowerCase() } };
}

/** The workspace as a command reads it: the kinds and lists the tools read,
 *  through the asker's own access, and no way to write. One per plan, since it
 *  remembers what it could not finish. */
export function readerOf(asked: WorkspaceApi): WorkspaceReader {
  const wsApi = askingKindsOnce(asked);
  const short: Unfinished[] = [];
  let kindsFailed = false;
  const noted = (listed: ListRead | null, words: Pick<Unfinished, "things" | "list">): ListRead | null => {
    if (!listed) short.push({ ...words, read: 0, failed: true });
    else if (!listed.whole) short.push({ ...words, read: listed.some.length, failed: listed.failed, ...(listed.total !== undefined ? { total: listed.total } : {}) });
    return listed;
  };
  return {
    unfinished: () => short,
    get: (path) => wsApi.request("GET", path),
    async kinds() {
      const r = await wsApi.request("GET", KINDS_AS_THEIR_READER).catch(() => null);
      if (r && r.status < 400 && Array.isArray(r.body?.items)) return fetchKinds(wsApi);
      if (!kindsFailed) short.push({ things: thingsCalled("list"), read: 0, failed: true });
      kindsFailed = true;
      return [];
    },
    async list(kind) {
      const listed = await readPages(async (cursor, limit) => {
        const r = await getTool("list_records")!.execute(wsApi, { kind, limit, ...(cursor ? { cursor } : {}) });
        if (!r.ok) return null;
        const body = r.data as { items?: unknown; total?: unknown; next_cursor?: unknown };
        if (!Array.isArray(body.items)) return null;
        return { items: body.items, next: typeof body.next_cursor === "string" ? body.next_cursor : null, ...(typeof body.total === "number" ? { total: body.total } : {}) };
      }, true);
      if (listed?.whole) return listed;
      return noted(listed, namedAs(kind, (await fetchKinds(wsApi).catch(() => [])).find((k) => k.id === kind)));
    },
    async listAt(path, noun) {
      const listed = await readPages(async (cursor, limit) => {
        const r = await wsApi.request("GET", `${path}${path.includes("?") ? "&" : "?"}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        const body = r.body as { items?: unknown; matching?: unknown; next_cursor?: unknown };
        // An address that never says whether there is more can't be read whole.
        if (r.status >= 400 || !Array.isArray(body.items) || body.next_cursor === undefined) return null;
        return { items: body.items, next: typeof body.next_cursor === "string" ? body.next_cursor : null, ...(typeof body.matching === "number" ? { total: body.matching } : {}) };
      }, false);
      return noted(listed, { things: { singular: noun, plural: pluralise(noun) } });
    },
  };
}

/** Lists named before the rest are counted. */
const NAMED = 3;

/** "read 2000 of 3400 parts and could not read the locations": what was read
 *  of each unfinished list, as the end of a sentence. */
export function readSaid(short: readonly Unfinished[]): string {
  const said = short.slice(0, NAMED).map((u) => {
    const where = u.list ? ` in ${u.list}` : "";
    if (u.failed && u.read === 0) return `could not read the ${u.things.plural}${where}`;
    const of = u.total !== undefined && u.total > u.read ? `${u.read} of ${countOf(u.total, u.things)}` : `the first ${countOf(u.read, u.things)}`;
    return `read ${of}${where}${u.failed ? " before the list stopped answering" : ""}`;
  });
  if (short.length > NAMED) said.push(`did not finish ${countOf(short.length - NAMED, "more list")}`);
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said[said.length - 1]}` : said[0] ?? "";
}

/** A summary with what was read of what at the end of it, before anyone
 *  presses yes. In the summary and not the note: every place that shows an
 *  offer shows its summary, and not all of them show a note. */
export function withWhatWasRead(summary: string, short: readonly Unfinished[]): string {
  if (!short.length) return summary;
  const said = readSaid(short);
  const own = summary.trim();
  return `${own}${/[.!?]$/.test(own) ? "" : "."} ${said.charAt(0).toUpperCase()}${said.slice(1)}, so there may be more.`;
}
