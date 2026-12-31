// The scan item's `suggested_metadata` bag — and the one safe way to write it.
//
// The bag has ELEVEN independent writers: the barcode/vendor/web identify, the
// photo identify, the photo cross-check, the matchmaker, apply-theme, the scan
// history, the catalog-image lock, the photo gallery, the split/combine/attach
// flows, the intake inserts — and the USER (box_state, reviewed, keep_grouped).
// Several run DETACHED, tens of seconds after the request that spawned them.
//
// So a write that hands Postgres a whole new object silently destroys every key
// it didn't happen to know about. That is not a hypothetical: it shipped as
// `keep_grouped` being thrown away (a re-run erased the user's ANSWER and asked
// the question again), as `photo_distinct` being erased mid-re-run (the split
// offer vanished, then a second vision call was paid to rediscover it), and — the
// worst one — as a *transient rate-limit* replacing the entire bag with
// `{rate_limited: true}`, taking `receipt_group_id` and `import_provenance` with
// it. The old code knew: `enrichBarcodeItem` carried a `reassertLockedImage()`
// helper whose only job was to put ONE key back after the clobber.
//
// Rescuing keys one at a time does not scale and never will. Write through
// `mergeMeta()` instead: it names the keys YOUR pass owns, drops exactly those
// DB-side, and overlays your new ones — atomically, in one statement, with no
// read-modify-write. Everything anyone else wrote is untouched, including keys
// written between your SELECT and your UPDATE.
//
// Enforced by `pnpm run lint jsonb-merge`.

import { sql } from "kysely";
import type { RawBuilder } from "kysely";

/**
 * Keys an IDENTIFY pass owns (barcode, vendor, web-search, photo). Each identify
 * clears all of them and re-sets what it found, so a value a NEW read no longer
 * produces (a `series` it stopped recognising, a `low_trust` flag on a code that
 * resolved cleanly this time) cannot linger from the previous run.
 */
export const IDENTIFY_OWNED_KEYS = [
  "source",
  "method",
  "category",
  "description",
  "entity_type",
  "series",
  "title_variants",
  "photo_read",
  "serial_number",
  "barcode_source",
  "fields",
  "name_from_listing",
  "listing_images_tried",
  "model",
  "raw",
  "low_trust",
  "pack_size",
  // What the catalog lists a food as containing: a fact about THIS read of the
  // catalog, so a read that lists none clears what an earlier one kept.
  "allergens",
  "traces",
  "decoded",
  "enriched_from",
  "rate_limited",
  // "There is a live queue job retrying this row" — set beside rate_limited when
  // the retry is enqueued, so a forced re-run that hits the throttle again does
  // not start a second parallel chain. Owned here so a successful identify
  // releases it; the retry worker releases it itself on its no-result and
  // budget-spent endings, which never come back through an identify write.
  "retry_queued",
  // The retry is for a catalog that could not be ASKED (a timeout, a refused
  // key), not one that said it was busy: the row's words differ (#3710).
  "lookup_unreachable",
  // Why the last identify produced no name (the coded reason the card's note
  // and remedy read), and what the receipt-shape check made of the image.
  // Both are this pass's findings about THIS read; a new read replaces them.
  "identify_failure",
  // Which AI answered when the first one asked did not (#3819): about this
  // read, so a new read replaces it.
  "ai_answered_by",
  // A read queued for when the AI answers again, and the name a hint gave
  // while it was away (hint-without-ai.ts): a read that lands settles both.
  "ai_rerun_queued",
  "renamed_from_hint",
  // A hosted identify the service queued (hosted-identify-job.ts): a read
  // that lands, from that job or any other, settles it.
  "hosted_identify_job",
  "receipt_shape",
  // What a listing screenshot printed about the sale (listing-evidence.ts):
  // a read of THIS picture, so a new read replaces it.
  "listing",
  "receipt_decided_by",
  // NOT "purchases_order_id" / "receipt_group_id" on an item a person attached
  // paperwork to: which receipt this was bought on is a FACT about the purchase,
  // not an output of the identify pass, and a re-run has no standing to forget
  // it. Same reasoning as photo_wanted and user_hint below.
  //
  // NOT "photo_wanted", for the same reason as user_hint below: it is a PERSON
  // saying "I will photograph this myself", and an AI re-run has no standing to
  // decide they changed their mind. Re-running is in fact the likeliest thing
  // to do to an item whose picture is wrong, so listing it here would delete
  // the intent at exactly the moment it was formed. Only the user clears it, or
  // the photo arriving does.
  //
  // NOT "user_hint": it is the USER's correction, not a pipeline output. Listing
  // it here meant any identify pass that didn't re-write it DELETED it — and the
  // barcode path's last resort (nameFromPhoto) doesn't, so a re-run WITH a hint
  // resolved correctly, then wiped the hint at the final step. The colour derived
  // from it vanished with it, and the image search silently reverted to the
  // colourless phrase mid-run (reported 2026-07-30: "it changed the title/search term
  // to have nothing to do with black"). The undo-rerun path already documents the
  // rule this list contradicted: an undo reverts the RUN, not the person.
  "photo_observations",
  "photo_distinct",
  "photo_individuals",
  "photo_observed_for",
  "photo_is_receipt",
  "packaging",
  // The photo cross-check gate: a barcode hit WITH a scan photo shows as
  // "checking…" at a damped confidence until the cross-check confirms or corrects
  // it, so a collided/reused UPC never flashes a confident wrong product. Owned by
  // the identify pass that sets them; the cross-check clears them when it resolves.
  "photo_check_pending",
  "pending_confidence",
  "pending_notes",
] as const;

/**
 * Terminal markers a FRESH identity invalidates: the matchmaker must re-run
 * against the new name, and until it does the UI has to read "still working"
 * rather than showing a settled card over in-flight AI calls.
 */
export const PIPELINE_TERMINAL_KEYS = ["matched_at", "finalized_at", "match_failed"] as const;

/**
 * A jsonb expression that DROPS `drop` and then overlays `set`, evaluated against
 * the row's LIVE value. The only sanctioned way to update `suggested_metadata`.
 *
 *   suggested_metadata: mergeMeta({ source: "vision" }, IDENTIFY_OWNED_KEYS)
 *     → (coalesce(suggested_metadata,'{}') - 'source' - 'category' - …) || '{"source":"vision"}'
 *
 * `drop` keys are compile-time constants from this file, never user input.
 */
export function mergeMeta(
  set: Record<string, unknown>,
  drop: readonly string[] = [],
): RawBuilder<unknown> {
  const dropped = drop.length ? sql.raw(drop.map((k) => `- '${k}'`).join(" ")) : sql.raw("");
  return sql`(coalesce(suggested_metadata, '{}'::jsonb) ${dropped}) || ${JSON.stringify(set)}::jsonb`;
}

/** Merge maps kept inside the bag (a stamp per field) key by key, DB-side, so
 *  an entry another pass wrote into the same map meanwhile stands. */
export function mergeMetaMaps(maps: Readonly<Record<string, Record<string, unknown>>>): RawBuilder<unknown> {
  return Object.entries(maps).reduce(
    (acc, [key, map]) => sql`${acc} || jsonb_build_object(${key}::text, coalesce(suggested_metadata->${key}::text, '{}'::jsonb) || ${JSON.stringify(map)}::jsonb)`,
    sql`coalesce(suggested_metadata, '{}'::jsonb)` as RawBuilder<unknown>,
  );
}

/** Drop keys and set nothing — e.g. releasing the user's catalog-image lock. */
export function dropMeta(drop: readonly string[]): RawBuilder<unknown> {
  return mergeMeta({}, drop);
}

/**
 * What an identify pass writes: its own keys re-set, the pipeline's terminal
 * markers cleared, and every other writer's keys left exactly as they were.
 *
 * `keep` spares an identify-owned key from the clear — for a value the NEW read
 * didn't produce but the PREVIOUS one did, and which is still true (the cached
 * observation of an unchanged photo). Without it, the alternative is to re-buy an
 * answer we already have.
 */
export function identityMeta(
  set: Record<string, unknown>,
  opts: { alsoDrop?: readonly string[]; keep?: readonly string[] } = {},
): RawBuilder<unknown> {
  const keep = new Set(opts.keep ?? []);
  const drop = [...IDENTIFY_OWNED_KEYS, ...PIPELINE_TERMINAL_KEYS, ...(opts.alsoDrop ?? [])].filter(
    (k) => !keep.has(k),
  );
  return mergeMeta(set, drop);
}

/** Every research hint the user has given this item, OLDEST FIRST.
 *
 *  Hints ACCUMULATE. Two later hints can contradict ("color: black", then
 *  "color: navy") or be about completely different things ("color: black", then
 *  "it's the loose fit"). Returning only the newest — which is what the first
 *  cut did — silently threw away the older ones, so correcting the size would
 *  have dropped the colour the user had already given (reported 2026-07-30: "they
 *  could contradict, or be completely unrelated").
 *
 *  So the SEQUENCE is the fact, and the consumer decides: the identify prompt
 *  shows them all and says later ones override earlier ones where they conflict;
 *  the colour resolver scans newest-first and takes the first colour it finds.
 *
 *  Sources: the item's history (a hinted run keeps its text) plus the stored
 *  `user_hint`, which is the newest. Reading history is also what recovers hints
 *  wiped before `user_hint` became durable. Deduped (re-typing the same
 *  correction is one fact, not two) and capped, newest kept. */
const MAX_HINTS = 5;

export function standingHints(meta: Record<string, unknown> | null | undefined): string[] {
  const m = meta ?? {};
  const out: string[] = [];
  const history = Array.isArray((m as { history?: unknown }).history)
    ? ((m as { history: Array<Record<string, unknown>> }).history)
    : [];
  for (const e of history) {
    if (e && (e.action === "rerun-hint" || e.action === "hint") && typeof e.note === "string" && e.note.trim()) {
      out.push(e.note.trim());
    }
  }
  const stored = typeof m.user_hint === "string" ? m.user_hint.trim() : "";
  if (stored) out.push(stored);
  // Dedupe keeping the LAST occurrence: re-stating a correction makes it recent,
  // not duplicated.
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (let i = out.length - 1; i >= 0; i--) {
    const key = out[i]!.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.unshift(out[i]!);
  }
  return deduped.slice(-MAX_HINTS);
}

/** The single most recent hint — for the surfaces that carry one string (the
 *  matchmaker's authoritative correction, the history note). The full sequence
 *  is standingHints(). */
export function standingHint(meta: Record<string, unknown> | null | undefined): string | null {
  const all = standingHints(meta);
  return all.length ? all[all.length - 1]! : null;
}

/** The catalog picture belongs to the person once they picked one
 *  (`catalog_image_user_set`, stamped by the catalog-image endpoint). Every
 *  detached writer of the catalog picture (a download that lands seconds
 *  after the search that started it) puts this on its UPDATE, so a pick made
 *  while the search was out is never overwritten (2026-09-17: a rename started
 *  a web search, the person picked their own photo, the search's result
 *  landed over it). A check at the start of the search is not enough; the
 *  write is where the race is. */
export const CATALOG_PICTURE_NOT_PERSONS = sql<boolean>`coalesce((suggested_metadata->>'catalog_image_user_set')::boolean, false) = false`;
