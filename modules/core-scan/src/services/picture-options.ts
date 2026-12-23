// THE ladder for a web picture, for every surface that wants one.
//
// Three surfaces search for pictures: the catalog tile filled on every scan
// (enrich-photo.ts), the entity picker (/image-options) and the scan inbox
// card's strip (/inbox/:id/photo-options). Each used to call the engine on
// its own, so every improvement landed on one and not the others: the second
// source, the shop-less retry and the honest "the engine is not answering"
// flag reached the picker while the inbox card still said `nothing found for
// "Apple Cider"` under a tile the library had just filled with two glasses
// of it (2026-09-07). One function now; the capability registry
// (scan:picture-options-pool) keeps the engine and the library private to it.
//
// The ladder:
//   1. a FRESH thing asks the photo library first, by its plain name. It
//      answers "roma tomatoes" with tomatoes and never a tin, and it does not
//      count our asks;
//   2. the engine, asked one at a time per process with a breath between
//      asks (a burst earns the address a wall that lasts hours);
//   3. the engine again for the plain thing when the shop-prefixed phrase
//      came back empty ("Lidl Chicken Breast" is empty, "Chicken Breast" is
//      not; the shop still ranks);
//   4. the library, for packaged goods too, when the engine refused;
//   5. `throttled: true` when anything did not answer, so the caller says
//      "busy" and never "no picture of this product".
// An answered but empty engine is asked again without the unit number, then
// for the plain thing, and then the library is (#10058).

import {
  searchImages as engineSearch,
  rankImageOptions,
  withoutWords,
  DdgThrottledError,
  type DdgImageResult,
} from "./ddg-images.js";
import { mergeOptionPools, searchCommonsImages as librarySearch } from "./commons-images.js";
import { webSearchEnabled } from "./barcode-lookup.js";
import { readOverlayCassette, replayingWeb } from "./web-replay.js";
import { isStockPreviewResult } from "./stock-preview.js";

export interface PictureOptionsAsk {
  /** The engine's phrase: name plus brand or shop plus any hints. */
  query: string;
  /** The plain name, for the library and for ranking what it answers.
   *  Defaults to the query with the brand words removed. */
  name?: string | null;
  /** The engine's phrase without the shop, for the second ask. Defaults to
   *  the query with the brand words removed. */
  plainQuery?: string | null;
  /** The derived phrase without the "#2" that says which of several it is,
   *  asked when the first came back empty. Never set for a typed phrase. */
  unitless?: string | null;
  /** Ranks. Removed from the library ask and the second engine ask. */
  brand?: string | null;
  color?: string | null;
  /** A fresh category: the library goes first, and the ranker penalises tins. */
  fresh?: boolean;
  limit?: number;
}

export interface PictureOptions {
  items: DdgImageResult[];
  /** The phrase the pictures answer: what a search box shows. */
  searched: string;
  /** The engine refused or could not be reached. Distinct from an empty
   *  answer: it says nothing about the product. */
  throttled: boolean;
  /** Where the pictures came from, for the log line. */
  from: "library" | "engine" | "both" | "none";
}

/** The searches, injectable so the ladder can be tested without a network. */
export interface PictureSources {
  engine: (query: string, limit: number) => Promise<DdgImageResult[]>;
  library: (name: string, limit: number) => Promise<DdgImageResult[]>;
}

/** One engine ask at a time per process, with a breath between them. Serial
 *  alone was not enough: twelve back-to-back asks still earned a wall that
 *  lasted over an hour (2026-09-06). The library is not queued; it has a
 *  stated rate policy we are nowhere near. */
const SEARCH_SPACING_MS = 1500;
/** How long the engine rests after a wall. Every ask in that time, and every
 *  one already waiting its turn, is answered "refused" at once: the row says
 *  busy and the pictures sweep asks again later. Without it an unreachable
 *  engine cost each queued ask its full timeout in turn, and a split's pieces
 *  waited minutes for their match behind pictures nobody would get (#8541). */
export const ENGINE_REST_MS = 10 * 60 * 1000;

/** The engine as every ask reaches it: one at a time, a breath between asks,
 *  and a rest after a wall. Exported for the test, with the clock and the
 *  breath injectable. */
export function queuedEngine(
  ask: (query: string, limit: number) => Promise<DdgImageResult[]>,
  opts: { spacingMs?: number; restMs?: number; now?: () => number } = {},
): (query: string, limit: number) => Promise<DdgImageResult[]> {
  const { spacingMs = SEARCH_SPACING_MS, restMs = ENGINE_REST_MS, now = Date.now } = opts;
  let restUntil = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const resting = () => now() < restUntil;
  return (query, limit) => {
    const turn = async () => {
      if (resting()) throw new DdgThrottledError(0, "unreachable");
      try {
        return await ask(query, limit);
      } catch (err) {
        if (err instanceof DdgThrottledError) {
          restUntil = now() + restMs;
          console.warn(`[core-scan] picture engine ${err.reason}; resting it for ${Math.round(restMs / 60_000)} min, asks meanwhile read as busy`);
        }
        throw err;
      }
    };
    const run = chain.then(turn, turn);
    // No breath after an ask the rest answered: nothing went to the engine.
    chain = run.catch(() => undefined).then(() => (resting() ? undefined : new Promise<void>((r) => setTimeout(r, spacingMs))));
    return run;
  };
}

/** The same switch the barcode web search honours (the self-host privacy
 *  master and COBBLR_SCAN_WEBSEARCH): off, and no surface reaches the web
 *  for a picture either. The picture ladder used to ignore it, so a
 *  workspace that had turned third-party lookups off still sent every
 *  item name to the engine, and the integration suite's API asked the real
 *  engine on every commit until a test timed out twice in a row because the
 *  engine was in a mood (2026-09-07). One switch, read at ask time so a
 *  test can flip it. */
const NONE: PictureSources = { engine: async () => [], library: async () => [] };
const REAL: PictureSources = { engine: queuedEngine(engineSearch), library: librarySearch };
// Replaying (web-replay.ts) reads cassettes and never the network, so the
// web-search switch has nothing to protect there.
const REPLAY: PictureSources = { engine: engineSearch, library: librarySearch };
function liveSources(): PictureSources {
  return overlaid(replayingWeb() ? REPLAY : webSearchEnabled() ? REAL : NONE);
}

/** A query the overlay recorded (web-replay.ts) is answered before the
 *  queue and the web-search switch: a cassette sends nothing, so neither the
 *  engine's rest after another walk's wall nor the breath between asks
 *  stands in front of it. */
export function overlaid(sources: PictureSources): PictureSources {
  return {
    engine: (query, limit) => {
      const recorded = readOverlayCassette<DdgImageResult[]>("images", query);
      return recorded ? Promise.resolve(recorded.slice(0, limit)) : sources.engine(query, limit);
    },
    library: (name, limit) => {
      const recorded = readOverlayCassette<DdgImageResult[]>("library", name);
      return recorded ? Promise.resolve(recorded.slice(0, limit)) : sources.library(name, limit);
    },
  };
}

export async function pictureOptions(ask: PictureOptionsAsk, sources: PictureSources = liveSources()): Promise<PictureOptions> {
  const { query, brand = null, color = null, fresh = false, limit = 12 } = ask;
  const unitless = ask.unitless?.trim() || query;
  const name = ask.name?.trim() || withoutWords(unitless, brand);
  const plainQuery = ask.plainQuery?.trim() || withoutWords(unitless, brand);
  let throttled = false;
  let libraryFailed = false;
  // A stock agency's preview is watermarked by design and is never offered
  // (stock-preview.ts, #3804). Dropped as it arrives, so the next result ranks
  // up, and an answer that was nothing but previews reads as empty, which
  // sends the plain phrase out as it would for no answer at all.
  const engine = (phrase: string) =>
    sources
      .engine(phrase, 24)
      .then(withoutStockPreviews)
      .catch((err: unknown) => {
        // Refused, unreachable or broken: none of them is an answer.
        throttled = true;
        if (!(err instanceof DdgThrottledError)) console.warn(`[core-scan] picture search failed for ${JSON.stringify(phrase)}: ${(err as Error).message}`);
        return [] as DdgImageResult[];
      });
  const library = () =>
    sources
      .library(name, 12)
      .then(withoutStockPreviews)
      .catch(() => {
        libraryFailed = true;
        return [] as DdgImageResult[];
      });

  let fromLibrary: DdgImageResult[] = [];
  let fromEngine: DdgImageResult[] = [];
  if (fresh) {
    fromLibrary = await library();
    if (fromLibrary.length) console.log(`[core-scan] ${fromLibrary.length} library pictures for ${JSON.stringify(name)}`);
  }
  // A fresh thing the library answered for does not ask the engine at all:
  // the engine's best answer for it is a tin, and every ask costs standing.
  let searched = query;
  if (fromLibrary.length === 0) {
    for (const phrase of new Set([query, unitless, plainQuery])) {
      fromEngine = await engine(phrase);
      if (fromEngine.length) searched = phrase;
      if (fromEngine.length || throttled) break;
    }
    if (fromEngine.length === 0 && !fresh) {
      fromLibrary = await library();
      if (fromLibrary.length) console.log(`[core-scan] engine ${throttled ? "refused" : "empty"}; ${fromLibrary.length} library pictures for ${JSON.stringify(name)}`);
    }
  }
  const items = mergeOptionPools(
    rankImageOptions(fromEngine, brand, query, color, fresh),
    rankImageOptions(fromLibrary, brand, name, color, fresh),
    limit,
  );
  const from = fromEngine.length && fromLibrary.length ? "both" : fromEngine.length ? "engine" : fromLibrary.length ? "library" : "none";
  return { items, searched, throttled: throttled || (libraryFailed && items.length === 0), from };
}

function withoutStockPreviews(results: DdgImageResult[]): DdgImageResult[] {
  return results.filter((r) => !isStockPreviewResult(r));
}
