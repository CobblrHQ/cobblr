// Enrichment orchestrator. Pulled out of routes so it can be
// re-invoked from /rerun-ai without re-implementing.
//
// Today: barcode-only. Resolves via lookupBarcode(), caches the
// hit/miss in core_scan_barcode_cache, downloads the catalog
// image via the user's bearer token into core-files, and patches
// the inbox row with the suggestion. The whole thing is wrapped
// in a 12s race deadline in the caller (POST /scan) — if the
// resolver is slow we return the bare row immediately and let
// this finish detached.

import { shownImage } from "./shown-images.js";
import { noteSharedName, sharedTitleOf } from "./shared-title.js";
import { pictureColour, pictureColours, colourContradiction, colourShows, looksDifferent } from "./picture-colour.js";
import { ownPhotoColours } from "./withhold-picture.js";
import { listingImagesOf, looksOfRow, pictureVerdict, statedColoursOf } from "./picture-agrees.js";
import net from "node:net";
import { isBookSource, recordImage, replayImage } from "./catalog-replay.js";
import { lookup as dnsLookup } from "node:dns/promises";
import { outboundHoldMatches, pinnedRedirectingFetch } from "@cobblr/platform-net";
import { isPrivateIp } from "@cobblr/platform-contract/private-ip";
import type { Kysely } from "kysely";
import { sql } from "kysely";
import { browserImageHeaders } from "./image-fetch-headers.js";
import { platform } from "@cobblr/platform-contract";
import { PHOTO_CHECK_NOTE } from "@cobblr/platform-contract/scan-copy";
import { answerAgreesWithCode, durableOutcome, type BarcodeHit, type DurableBarcodeOutcome } from "./barcode-lookup.js";
import { isCatalogTestEntry, namesATestEntry } from "./catalog-test-entry.js";
import { hitVerdict } from "./hit-trust.js";
import { resolveBarcodeViaWebSearch, productTitle } from "./barcode-websearch.js";
import { reportBarcodeCorrection, unitLotsOf } from "./barcode-corrections.js";
import { catalogAnswerForCode } from "./catalog-answer.js";
import { cleanListingTitle } from "./listing-title.js";
import { BookDoorUnavailable, classifyScanCode, resolveIsbn, resolveAsin, isbnFieldsForHit, ISBN_DECODER_ID, type ScanCodeType } from "./scan-router.js";
import { readScanFrameLot } from "./scan-frame-label.js";
import { crossCheckScanPhoto, identifyImage, parsePackSize, refreshCatalogImageByName, type PendingReplaced } from "./enrich-photo.js";
import { identityMeta, mergeMeta, CATALOG_PICTURE_NOT_PERSONS } from "./metadata.js";
import { allergenMeta, asksOpenFoodFacts, openFoodFactsTags } from "./open-facts-allergens.js";
import { nameFromAmazonLabel } from "./fnsku-label.js";
import { looksNonEnglish } from "./catalog-normalize.js";
import { trimCatalogMarginsWithVerdict } from "./trim-margins.js";
import { cropToUnit } from "./unit-crop.js";
import { cropToFirstUnit } from "./unit-profile.js";
import type { UnitSide } from "./rank-photo.js";
import { enqueueRetryLookup, retryNote } from "./retry-lookup.js";
import { rejectionNote, type RejectedRequest, type RejectionReason } from "./enrich-feedback.js";
import { tidyTruncatedName, withoutInvisibles } from "./item-name.js";
import { BARCODE_NS } from "./barcode-cache.js";
import { findDecoder } from "./identifier-registry.js";
import { registerBuiltinDecoders } from "./vin-decode.js";
import { readDecodeCache, writeDecodeCache, decodeCacheKey } from "./decode-cache.js";
import type { CoreScanDB } from "../db.js";
import { isStockPreviewUrl } from "./stock-preview.js";

// Register the built-in identifier decoders (VIN) once, at module load
// (idempotent). enrichBarcodeItem dispatches a scanned code whose SHAPE a
// decoder claims to that decoder instead of the UPC barcode chain — see step 0c.
registerBuiltinDecoders();

// Cross-tenant barcode cache namespace + value shape. A UPC means the same
// product for every workspace, so we resolve each ONCE for the whole host
// (critical on a shared-egress-IP public deploy where the upcitemdb free-tier
// quota is shared across all tenants). A genuine MISS is cached with a TTL so a
// product later added to the catalog gets re-checked; a HIT never expires.
const GLOBAL_MISS_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
interface BarcodeCacheValue {
  found: boolean;
  source: string;
  title: string | null;
  brand: string | null;
  model: string | null;
  description: string | null;
  category: string | null;
  image_url: string | null;
  raw: Record<string, unknown>;
}

// Cached-hit freshness (stale-while-revalidate): a cache entry older than this
// is SERVED (instant scan) but re-checked against the box resolver in the
// background, so a BIdb correction made anywhere propagates to every instance
// within a day of the next scan — instead of a stale shared-cache entry
// outliving the fix forever (the "96 Packs survived its own correction" hole).
// The stamp rides INSIDE raw (__fetched_at) so it survives both cache layers
// verbatim; entries from before the stamp existed count as stale.
const CACHE_REVALIDATE_MS = 24 * 60 * 60 * 1000;

function stampFetchedAt(raw: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return { ...(raw ?? {}), __fetched_at: Date.now() };
}

/** A decoded hit's bag (an ISBN's author, year, isbn) rides in the cache
 *  inside `raw`, the one jsonb both caches already carry, under a reserved
 *  key beside `__fetched_at`. It used to be dropped: a cached book came back
 *  with its title and no bag, so every later scan of it re-asked Open
 *  Library live for the author, and lost it whenever that call was throttled
 *  (#2992). A cached hit is now as rich as the live one. */
export function withDecoded(raw: Record<string, unknown> | null | undefined, hit: Pick<BarcodeHit, "fields" | "decoder_id"> | null): Record<string, unknown> {
  const base = { ...(raw ?? {}) };
  delete base.__decoded;
  return hit?.fields && hit.decoder_id ? { ...base, __decoded: { decoder_id: hit.decoder_id, fields: hit.fields } } : base;
}

export function decodedOf(raw: Record<string, unknown> | null | undefined): Pick<BarcodeHit, "fields" | "decoder_id"> {
  const d = (raw as { __decoded?: { decoder_id?: unknown; fields?: unknown } } | null)?.__decoded;
  if (!d || typeof d.decoder_id !== "string" || !d.fields || typeof d.fields !== "object") return {};
  return { decoder_id: d.decoder_id, fields: d.fields as Record<string, string | number> };
}

/** Both caches, one write: a hit worth keeping is worth keeping everywhere. */
async function cacheHit(ctx: EnrichContext, hit: BarcodeHit): Promise<void> {
  const value: BarcodeCacheValue = {
    found: true,
    source: hit.source,
    title: hit.title ?? null,
    brand: hit.brand ?? null,
    model: hit.model ?? null,
    description: hit.description ?? null,
    category: hit.category ?? null,
    image_url: hit.image_url ?? null,
    raw: stampFetchedAt(withDecoded(hit.raw, hit)),
  };
  await writeTenantCache(ctx, value).catch((err) =>
    console.error("[core-scan] tenant cache write failed:", (err as Error).message),
  );
  await platform()
    .sharedCache.put(BARCODE_NS, ctx.upc, value)
    .catch((err) => console.error("[core-scan] shared cache write failed:", (err as Error).message));
}

/** Detached: re-consult the box resolver for a stale cached hit; on a changed
 *  answer, refresh both caches and — when the item still shows the stale name —
 *  the item itself (the same lazy-fill pattern the enrich overrun uses). */
async function revalidateStaleHit(ctx: EnrichContext, staleTitle: string | null): Promise<void> {
  // The same catalog step a scan takes (case codes, the book catalog, the
  // listing clean-up), so a refresh never renames an item back to what the
  // scan had already corrected.
  const answer = await catalogAnswerForCode(ctx.upc, ctx.orgId);
  if (!answer.hit) return; // keep serving the old value
  const fresh = answer.hit;
  const value: BarcodeCacheValue = {
    found: true,
    source: fresh.source,
    title: fresh.title ?? null,
    brand: fresh.brand ?? null,
    model: fresh.model ?? null,
    description: fresh.description ?? null,
    category: fresh.category ?? null,
    image_url: fresh.image_url ?? null,
    raw: stampFetchedAt(withDecoded(fresh.raw, fresh)),
  };
  await writeTenantCache(ctx, value).catch(() => {});
  await platform().sharedCache.put(BARCODE_NS, ctx.upc, value).catch(() => {});
  const freshTitle = withBrandPrefix(fresh.title || null, fresh.brand);
  if (!freshTitle || !staleTitle || norm2(freshTitle) === norm2(staleTitle)) return;
  // The resolver's answer CHANGED (a correction landed). Fix the item too —
  // only while it's still pending and still wearing the stale name.
  const cur = await ctx.db
    .selectFrom("core_scan_inbox_items")
    .select(["status", "suggested_name"])
    .where("id", "=", ctx.itemId)
    .executeTakeFirst();
  if (!cur || cur.status !== "pending" || norm2(cur.suggested_name ?? "") !== norm2(staleTitle)) return;
  await ctx.db
    .updateTable("core_scan_inbox_items")
    .set({
      suggested_name: freshTitle,
      ...(fresh.brand ? { suggested_manufacturer: fresh.brand } : {}),
      ...(catalogImageUrlOrNull(fresh.image_url) ? { catalog_image_url: fresh.image_url } : {}),
      ai_notes: `Identified via ${SOURCE_LABEL[fresh.source] ?? fresh.source} (refreshed — the shared entry was updated).`,
      updated_at: new Date(),
    })
    .where("id", "=", ctx.itemId)
    .execute();
}

const norm2 = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

// Human-readable provider names for the "Resolved via …" provenance note (the
// raw tier ids — openfoodfacts, go-upc — aren't friendly to a user).
const SOURCE_LABEL: Record<string, string> = {
  "go-upc": "go-upc",
  upcitemdb: "UPCitemdb",
  openfoodfacts: "Open Food Facts",
  openproductsfacts: "Open Products Facts",
  openbeautyfacts: "Open Beauty Facts",
  openpetfoodfacts: "Open Pet Food Facts",
  openlibrary: "Open Library",
  musicbrainz: "MusicBrainz",
  "web-search": "a web search",
};
const sourceLabel = (s: string): string => SOURCE_LABEL[s] ?? s;

// Provenance string for the inbox note. When the shared box resolver served the
// result from the Barcode Intelligence DB (its cache or the OFF mirror), it
// stamps raw.resolver.cache==="hit" — that's an instant DB hit, not a live
// provider fetch, so we prefix "BIdb / " to make the source honest.
function provenanceLabel(hit: BarcodeHit): string {
  const served = (hit.raw as { resolver?: { cache?: string } })?.resolver?.cache === "hit";
  return (served ? "BIdb / " : "") + sourceLabel(hit.source);
}

/** Standardize a product name to LEAD WITH ITS BRAND when it doesn't already —
 *  a sparse source name like "Black Label No.7" (brand "Jack Daniel's") reads
 *  much better as "Jack Daniel's Black Label No.7". Skips when the brand is
 *  already present (full string, or all its significant words appear) so it never
 *  doubles up ("Jack Daniel's Jack Daniel's …"). Brand-less / nameless → unchanged. */
/** The stored name for a barcode/web result, brand-prefixed when the title omits
 *  it. Also the CHOKE POINT where a truncated title is trimmed: every barcode and
 *  web-search name write goes through here, so sanitising once covers them all
 *  rather than hoping each write site remembers (the identify boundary is
 *  handled at its own parser). A reply cut off mid-name otherwise lands on the
 *  card with an unclosed bracket. */
/** Legal forms and the words that name a company rather than a product. */
const LEGAL_FORM =
  /\b(?:s\.?a\.?\/n\.?v\.?|s\.?a\.?|n\.?v\.?|b\.?v\.?|gmbh(?:\s*&\s*co\.?\s*kg)?|kgaa|kg|ag|inc|incorporated|llc|l\.?l\.?c\.?|ltd|limited|plc|corp|corporation|co|company|s\.?p\.?a\.?|s\.?r\.?l\.?|sarl|sas|oy|ab|asa|a\/s|pty|pte|bhd|k\.?k\.?)\.?(?=\s|,|$)/gi;
const COMPANY_WORDS = /\b(?:services|holdings?|group|international|industries|enterprises|europe|usa|north america|trading)\b/gi;

/** The brand a shopper reads, from a source's brand field: a legal entity
 *  ("COCA-COLA SERVICES SA/NV") is trimmed to its brand ("COCA-COLA"). The
 *  manufacturer keeps the legal name; only a product's NAME uses this. */
export function consumerBrand(brand: string | null | undefined): string {
  const raw = (brand ?? "").trim();
  if (!raw) return "";
  const cut = raw.replace(LEGAL_FORM, " ").replace(COMPANY_WORDS, " ").replace(/[\s,]+$/g, "").replace(/\s{2,}/g, " ").trim();
  return cut || raw;
}

export function withBrandPrefix(name: string | null, brand: string | null): string | null {
  const n = tidyTruncatedName(name);
  const b = consumerBrand(brand);
  if (!n || !b) return name === null ? null : withoutInvisibles(name);
  const nl = n.toLowerCase();
  if (nl.includes(b.toLowerCase())) return n;
  const bw = b.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  if (bw.length > 0 && bw.every((w) => nl.includes(w))) return n;
  return `${b} ${n}`;
}

// Last resort when the barcode + web search find nothing: if the scan carried a
// photo, identify the item FROM the photo (vision) and use that as the name —
// turning the AI's clear "I can see what this is" into an actual title instead of
// leaving a blank "name required" row. Returns true when it named the item.
/** Vision's verdict on the scan photo. `named` = it identified the item (the row
 *  has been written). `visionRan` = the model actually answered; false means the
 *  call threw — no provider, not entitled, down — so NOTHING vision-based will
 *  run for this item, including the later cross-check. The hold rule needs that
 *  distinction: "the photo looked and couldn't tell" and "the photo never got to
 *  look" are the same boolean today, and treating the second as the first is how
 *  an unverifiable web guess got written as a name while AI was down. */
interface PhotoNameResult {
  named: boolean;
  visionRan: boolean;
}

/** Names a row was given by the item itself, never by a catalog. */
const ITEM_NAMED_SOURCES = new Set(["photo", "workspace"]);

/** Drop a catalog's name, brand, model and picture from a row whose code no
 *  catalog can know (a shop's own barcode, #6100). Nothing a person gave,
 *  nothing read off the item, and no picture the person chose is touched. */
async function clearCatalogIdentity(ctx: EnrichContext, lockedImg: { url: string | null; file_id: string | null } | null): Promise<void> {
  const row = await ctx.db.selectFrom("core_scan_inbox_items").select(["suggested_name", "suggested_metadata"]).where("id", "=", ctx.itemId).executeTakeFirst();
  const meta = (row?.suggested_metadata ?? {}) as { source?: unknown };
  const source = typeof meta.source === "string" ? meta.source : null;
  const fromCatalog = !!row?.suggested_name && !!source && !ITEM_NAMED_SOURCES.has(source) && !personNameOf(row.suggested_metadata);
  if (!fromCatalog && lockedImg) return;
  await ctx.db
    .updateTable("core_scan_inbox_items")
    .set({
      ...(fromCatalog ? { suggested_name: null, suggested_manufacturer: null, suggested_sku: null } : {}),
      ...(lockedImg ? {} : { catalog_image_url: null, catalog_image_file_id: null }),
      updated_at: new Date(),
    })
    .where("id", "=", ctx.itemId)
    .execute();
}

/** The identity a lookup's candidate is about to replace, kept at the photo
 *  gate so a candidate the photo contradicts is taken back, never kept
 *  (crossCheckScanPhoto, #6100). Undefined for a row with no name yet. */
async function identityBeforeCandidate(ctx: EnrichContext): Promise<PendingReplaced | undefined> {
  const r = await ctx.db
    .selectFrom("core_scan_inbox_items")
    .select(["suggested_name", "suggested_manufacturer", "suggested_sku", "catalog_image_url", "catalog_image_file_id", "suggested_metadata"])
    .where("id", "=", ctx.itemId)
    .executeTakeFirst();
  if (!r?.suggested_name) return undefined;
  const meta = (r.suggested_metadata ?? {}) as { source?: unknown; category?: unknown; entity_type?: unknown; photo_check_pending?: unknown; pending_replaced?: PendingReplaced };
  // Already gated (a second lookup before the check landed): the identity
  // before the FIRST candidate is the one to keep, not the candidate.
  if (meta.photo_check_pending === true && meta.pending_replaced) return meta.pending_replaced;
  if (meta.photo_check_pending === true) return undefined;
  return {
    name: r.suggested_name,
    manufacturer: r.suggested_manufacturer,
    sku: r.suggested_sku,
    catalog_image_url: r.catalog_image_url,
    catalog_image_file_id: r.catalog_image_file_id,
    source: typeof meta.source === "string" ? meta.source : null,
    category: typeof meta.category === "string" ? meta.category : null,
    entity_type: typeof meta.entity_type === "string" ? meta.entity_type : null,
  };
}

async function nameFromPhoto(ctx: EnrichContext, opts: { note?: string; meta?: Record<string, unknown> } = {}): Promise<PhotoNameResult> {
  const row = await ctx.db
    .selectFrom("core_scan_inbox_items")
    .select(["image_file_id"])
    .where("id", "=", ctx.itemId)
    .executeTakeFirst();
  if (!row?.image_file_id) return { named: false, visionRan: false }; // hardware-wedge scan, no photo
  const file =
    (await platform().files.read(ctx.orgId, row.image_file_id, "medium")) ??
    (await platform().files.read(ctx.orgId, row.image_file_id, "original"));
  if (!file) return { named: false, visionRan: false };
  // The user's corrections ride into THIS identify too. This is the path that
  // renamed the item when the web result was uncorroborated, so running it blind
  // to a hint is how a corrected item got re-named to something the user had
  // already ruled out.
  let visionRan = true;
  const identity = await identifyImage({
    orgId: ctx.orgId,
    imageB64: Buffer.from(file.bytes).toString("base64"),
    mediaType: file.mimeType,
    sourceId: ctx.itemId,
    userId: ctx.userId,
    bypassCache: !!ctx.hint || !!ctx.force,
    hint: ctx.hint,
    hints: ctx.hints,
  }).catch(() => {
    // A THROW means vision never answered (no provider / not entitled / down).
    // A null-name ANSWER means it looked and couldn't say. Only the second is
    // evidence about the item, so they must not collapse into one boolean.
    visionRan = false;
    return null;
  });
  if (!visionRan) return { named: false, visionRan: false };
  if (!identity?.name) return { named: false, visionRan: true };
  // The vision call can outlive the request's tenant pool — re-acquire.
  const db = (await platform().tenants.getDb(ctx.orgId)) as unknown as typeof ctx.db;
  await db
    .updateTable("core_scan_inbox_items")
    .set({
      suggested_name: identity.name,
      suggested_manufacturer: identity.brand,
      suggested_metadata: identityMeta({
        source: "photo",
        category: identity.category,
        entity_type: identity.entityType,
        // The read that named it also SAW the colour — keep it, or this path
        // (the barcode fallback) silently drops what the vision just learned.
        ...(identity.color ? { color: identity.color } : {}),
        // The identify read already counted what's in frame — carry it, so a
        // barcode-miss photo gets the same split offer a photo-only scan gets.
        ...(identity.observations
          ? {
              photo_observations: identity.observations,
              photo_distinct: identity.distinct,
              photo_individuals: identity.individuals,
              photo_observed_for: row.image_file_id,
            }
          : {}),
        ...(opts.meta ?? {}),
      }) as never,
      ai_confidence: String(Math.min(identity.confidence, 0.7)),
      ai_notes: opts.note ?? "No catalog or web hit — named from your photo.",
      ai_suggested_at: new Date(),
      updated_at: new Date(),
    })
    .where("id", "=", ctx.itemId)
    .execute();
  return { named: true, visionRan: true };
}

// SSRF guard for an externally-sourced image_url (a catalog image, a marketplace
// listing photo). RESOLVES DNS and rejects any host that resolves to an internal
// address, using the canonical strict block set. The previous guard only
// inspected a LITERAL-IP host and skipped its own tailnet range, so a PUBLIC
// hostname resolving to an internal IP (the tailnet reference-catalog service,
// the LAN, 169.254 cloud metadata) sailed through — and the response was stored
// as a downloadable file, a read-SSRF with exfiltration (audit B2a). A catalog
// image is never legitimately on an internal network, so the strict set applies
// on every deployment. Async because it resolves.
/** Resolve + SSRF-validate an outbound URL and return the IP to PIN the
 *  connection to. Every resolved address is checked; the first is the pin (they
 *  all passed). Pinning closes the DNS-rebind window: a rebind between this check
 *  and undici's own connect can no longer land on a private address. Throws on an
 *  unsafe target. */
async function resolveSafeOutboundPin(u: URL): Promise<{ address: string; family: number }> {
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("blocked non-http(s) URL");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new Error("blocked internal host");
  }
  const literal = net.isIP(host);
  if (literal) {
    if (isPrivateIp(host)) throw new Error("blocked private address");
    return { address: host, family: literal };
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await dnsLookup(host, { all: true });
  } catch {
    throw new Error("blocked: host did not resolve");
  }
  if (records.length === 0 || records.some((r) => isPrivateIp(r.address))) {
    throw new Error("blocked: host resolves to a private/internal address");
  }
  return { address: records[0]!.address, family: records[0]!.family };
}

export async function assertSafeOutboundUrl(raw: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("blocked invalid URL");
  }
  await resolveSafeOutboundPin(u);
}

/**
 * Fetch an externally-sourced image, following redirects OURSELVES so every hop
 * is re-validated by resolveSafeOutboundPin (audit B2b/ISSUE-3). Without this a
 * public `image_url` that returns `302 -> http://<internal>/secret` would be
 * followed blindly and the internal body stored as a downloadable file. GET only
 * (all image paths are GET). Each hop also PINS the connection to the validated
 * IP (undici Agent), so the DNS-rebind window between check and connect is closed
 * too, matching the kernel guardedFetch.
 */
/** An image fetch that reached a stock agency's preview (#3804). */
export class StockPreviewRefused extends Error {
  constructor(url: string) {
    super(`a stock agency's preview is never used as a picture: ${url}`);
    this.name = "StockPreviewRefused";
  }
}

export async function guardedImageFetch(
  url: string,
  init: { headers?: Record<string, string>; signal?: AbortSignal },
): Promise<Response> {
  // A replay dir answers from its recorded pictures and never from the
  // network (catalog-replay.ts): a test's catalog is a fixture. A URL a test
  // HOLDS (platform-net outbound-hold, #3119) is that test's own I/O and
  // outranks the fixture: it goes to the loop, waits there, and answers from
  // the hold.
  const replayed = outboundHoldMatches(url) ? null : replayImage(url);
  if (replayed) return replayed;
  // The shared pinnedRedirectingFetch owns the redirect + pin loop; the image
  // policy (block private, always) is resolveSafeOutboundPin. GET only, so no
  // method/body handling. The final Agent is left for undici's idle reaper since
  // the caller streams the body (.blob()).
  const { response } = await pinnedRedirectingFetch({
    url,
    maxRedirects: 5,
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
    // A redirect can land a harmless-looking address on an agency's preview.
    validate: (u) => {
      if (isStockPreviewUrl(String(u))) throw new StockPreviewRefused(String(u));
      return resolveSafeOutboundPin(u);
    },
  });
  return recordImage(url, response as unknown as Response);
}

interface EnrichContext {
  /** Tenant DB for this workspace. */
  db: Kysely<CoreScanDB>;
  /** Org UUID — for the metered core-ai web-search identify call. */
  orgId: string;
  /** Inbox row id. */
  itemId: string;
  /** Org slug — used to build core-files URLs for the catalog
   *  image download. */
  orgSlug: string;
  /** UNREAD. Both of these described a core-files attach that used to go out
   *  over HTTP to our own api; `downloadCatalogImage` writes through the
   *  platform now and takes only `db`/`orgId`/`itemId`. Nothing in this file
   *  reads either field.
   *
   *  Optional rather than deleted so the six request-path callers keep passing
   *  what they have, but documented as dead so nobody concludes (as the queued
   *  retry nearly did) that background enrichment needs a token it cannot get. */
  bearer?: string;
  baseUrl?: string;
  /** The scanning user (null for a cron/background enrich) — passed to every
   *  AI call so their user-scoped personal connection resolves. */
  userId?: string | null;
  /** UPC to resolve. */
  upc: string;
  /** Skip BOTH cache tiers (tenant + cross-tenant shared) and re-resolve
   *  live. Rerun-AI sets this: deleting only the tenant row left the
   *  shared cache to answer with the stale pre-resolver result, so the
   *  box resolver was never asked again. The fresh result re-puts both
   *  caches below, healing the stale entry for every tenant. */
  force?: boolean;
  /** This run IS the queued retry chain (set only by retry-worker.ts). A
   *  throttled ending then rides core-queue's own backoff instead of enqueuing
   *  a second chain for the same row. Distinct from `force`, which a user's
   *  re-run also sets — a user's throttled re-run must RE-arm the server-side
   *  retry, not silently promise one. */
  fromRetryWorker?: boolean;
  /** The user pressed "This is wrong" — re-resolve across ALL sources and treat
   *  the result as AUTHORITATIVE: run the web identify unconditionally (not only
   *  when the provider name looks thin) and adopt a confident web result even if
   *  it isn't strictly "fuller" than the flagged one, then write the correction
   *  back to BIdb. Distrust-the-current-answer mode. */
  wrong?: boolean;
  /** The user pressed "Right product, but needs detail" — the IDENTITY is fine
   *  but the listing is thin (a bare "stratosphere gin"). Run the web identify
   *  unconditionally and accept a fuller name for the SAME product (keep the
   *  same-product guard, drop the must-add-hard-spec requirement) — fill in the
   *  proper name / spec / brand without changing what it is. */
  enrich?: boolean;
  /** The user's "what's wrong / what is it" note — folded into the web identify
   *  so a correction like "it's Maker's Mark" steers the re-resolution. */
  hint?: string;
  /** Every correction the user has given, oldest first; `hint` is the newest. */
  hints?: string[];
}

/** What the card says for a store's own label: the contract's sentence
 *  (scan-copy.ts), re-exported so the route test can assert the consequence
 *  by the words the person reads. */
export { STORE_CODE_NOTE } from "@cobblr/platform-contract/scan-copy";
import { STORE_CODE_NOTE as STORE_CODE_WORDS, STORE_CODE_FILED_NOTE, STORE_CODE_PHOTO_NOTE } from "@cobblr/platform-contract/scan-copy";
import { displayName, personNameOf } from "@cobblr/platform-contract/display-identity";

/** Identify a scanned or pasted code. A title the person shared with it
 *  (services/shared-title.ts) is already their name for the row; here it
 *  steers the search, and when nothing else identified the thing, the card
 *  says the name came from what they shared. */
export async function enrichBarcodeItem(ctx: EnrichContext): Promise<void> {
  const shared = await sharedTitleOf(ctx.db, ctx.itemId);
  try {
    await enrichCode(shared && !ctx.hint ? { ...ctx, hint: shared } : ctx);
  } finally {
    if (shared) await noteSharedName(ctx.db, ctx.itemId).catch((err: unknown) => console.error("[core-scan] shared name note failed:", (err as Error).message));
  }
}

async function enrichCode(ctx: EnrichContext): Promise<void> {
  // If the user hand-picked a catalog image, NO enrichment path may overwrite it —
  // it's their explicit choice and must survive a re-run/hint correction. The write
  // paths below still overwrite the catalog_image_* COLUMNS, so we hold the refs up
  // front and re-assert them after each path. `refreshCatalogImageByName` is the
  // matching guard on the detached enrichThinHit tail.
  //
  // The `catalog_image_user_set` LOCK no longer needs rescuing: those paths write
  // suggested_metadata through `identityMeta()`, which touches only the keys the
  // identify pass owns. (This helper used to re-stamp the lock because the writes
  // replaced the whole bag and dropped it — a one-key rescue from a blast radius
  // that was hitting a dozen other keys nobody had noticed. See
  // docs/design-decisions/scan-inbox-pipeline.md.)
  const lockRow = await ctx.db
    .selectFrom("core_scan_inbox_items")
    .select(["catalog_image_url", "catalog_image_file_id", "suggested_metadata", "image_file_id"])
    .where("id", "=", ctx.itemId)
    .executeTakeFirst();
  // The lot printed beside the barcode, read off the scan's own frame with the
  // OCR engine: no model, in the background (scan-frame-label.ts, #3792).
  if (lockRow?.image_file_id && !ctx.fromRetryWorker) {
    void readScanFrameLot(ctx.orgId, ctx.itemId).catch((e) =>
      console.error("[core-scan] reading the scan frame's lot threw:", (e as Error).message),
    );
  }
  // A scan photo means the barcode result can be CROSS-CHECKED against what the
  // user actually photographed. When one exists, a barcode hit is shown as
  // "checking…" at a damped confidence until crossCheckScanPhoto confirms or
  // corrects it — so a collided/reused UPC (198973386273 resolved to an action
  // figure over a photo of yarn) never flashes a confident wrong product.
  const hasScanPhoto = !!lockRow?.image_file_id;
  const lockedImg = (lockRow?.suggested_metadata as { catalog_image_user_set?: boolean } | null)
    ?.catalog_image_user_set
    ? { url: lockRow!.catalog_image_url, file_id: lockRow!.catalog_image_file_id }
    : null;
  const reassertLockedImage = async (): Promise<void> => {
    if (!lockedImg) return;
    await ctx.db
      .updateTable("core_scan_inbox_items")
      .set({
        catalog_image_url: lockedImg.url,
        catalog_image_file_id: lockedImg.file_id,
        suggested_metadata: sql`coalesce(suggested_metadata, '{}'::jsonb) || '{"catalog_image_user_set":true}'::jsonb` as never,
        updated_at: new Date(),
      })
      .where("id", "=", ctx.itemId)
      .execute();
  };

  // 0. Vendor scan-URL fast path. A scanned QR is often a maker's product
  // URL (a Polar spool → 3dqr.co/?i=…); a registered resolver fetches the
  // real product page instead of letting the generic barcode/web-search path
  // find the maker's marketing page. Nothing vendor-specific lives here — the
  // kernel just asks the registry (the maker-scan connector registers the
  // vendors). A miss falls straight through to the barcode path below.
  // `force` (a re-run) rides through so the vendor resolver bypasses its own
  // cache and re-fetches — otherwise a stale cached resolution survives a re-run.
  const vendor = await platform().scan.resolveUrl(ctx.upc, { force: ctx.force }).catch(() => null);
  if (vendor) {
    await ctx.db
      .updateTable("core_scan_inbox_items")
      .set({
        suggested_name: vendor.name,
        suggested_manufacturer: vendor.brand,
        catalog_image_url: await agreeingCatalogUrl(ctx, vendor.imageUrl, vendor.name ?? null),
        // `fields` ride in suggested_metadata so the commit can land them on
        // the created entity's metadata (size / batch_code for a spool, …).
        suggested_metadata: identityMeta({
          source: vendor.source,
          category: vendor.category,
          entity_type: vendor.entityType,
          fields: vendor.fields,
        }) as never,
        ai_confidence: "0.9",
        // User-facing note: name the maker/brand, never the internal resolver
        // id (e.g. "polar-pfil") — that's a private routing detail, not for users.
        ai_notes: vendor.brand
          ? `Matched from the ${vendor.brand} product page.`
          : "Matched from the maker's product page.",
        ai_suggested_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", ctx.itemId)
      .execute();
    // Download DETACHED: the row already carries catalog_image_url, and the
    // card renders a remote URL directly - the stored copy is for permanence,
    // not for first paint. Awaiting it held the scan response hostage to a
    // stranger's image server. Skipped entirely under a user lock (downloading
    // a file we would immediately un-point was pure waste).
    if (vendor.imageUrl && !lockedImg) void downloadCatalogImage(ctx, vendor.imageUrl).catch(() => {});
    await reassertLockedImage();
    return;
  }

  // 0b. Route by code TYPE. Only a real product barcode (UPC/EAN) belongs in the
  // go-upc/upcitemdb chain; an Amazon FNSKU/ASIN, an ISBN, or a URL would just
  // waste it — and a throttled budget would then falsely mark them "rate-limited"
  // and loop forever instead of giving up. See scan-router.
  const codeClass = classifyScanCode(ctx.upc);
  // Say on the row what KIND of code it is, for every kind a lookup does not
  // judge as a product barcode: the card reads it (the contract's
  // classifiedCodeOf) and never answers such a code with "we couldn't find
  // this barcode" (#4933). The FNSKU and store-code branches stamp their own.
  if (codeClass.type === "isbn" || codeClass.type === "asin" || codeClass.type === "url") {
    await ctx.db
      .updateTable("core_scan_inbox_items")
      .set({ suggested_metadata: sql`coalesce(suggested_metadata, '{}'::jsonb) || ${JSON.stringify({ code_type: codeClass.type })}::jsonb` as never })
      .where("id", "=", ctx.itemId)
      .execute();
  }
  if (codeClass.type === "fnsku") {
    // An Amazon fulfillment label identifies a unit only inside Amazon's
    // warehouse: no public database resolves it. But the sticker prints the
    // product's title under the code, and the scan frame holds the sticker,
    // so the title is read off it (OCR first, the vision model after) rather
    // than asking for another photo (#4933). Either way the row is FINAL
    // (ai_suggested_at), never left in the rate-limit retry loop.
    await nameFromAmazonLabel({ db: ctx.db, orgId: ctx.orgId, itemId: ctx.itemId, userId: ctx.userId, code: codeClass.code });
    return;
  }
  if (codeClass.type === "store-code") {
    // A shop's own label (GS1 restricted circulation, see isStoreCode). No
    // provider is asked and neither cache is written: the number is meaningful
    // only inside that shop, so any catalog hit would be a coincidence, and
    // the shared cache would then serve that coincidence to every workspace.
    // Its name comes from the item itself (#6100): this workspace's own
    // filing of the same code first (the same shop's label means the same
    // thing here), then the photo and its label. Only with neither does it
    // ask to be named. FINAL (ai_suggested_at) so it never sits in the retry
    // loop. Naming it on the card re-routes it through the matchmaker.
    // A name and picture an earlier global lookup wrote are some other shop's
    // product, so they go (the J. Jill skirt on the cumin); a person's name,
    // a photo read, this workspace's filing and a picture the person chose
    // stay.
    await clearCatalogIdentity(ctx, lockedImg);
    const filed = await ctx.db
      .selectFrom("core_scan_inbox_items")
      .select(["suggested_name", "suggested_manufacturer", "suggested_metadata"])
      .where("barcode_text", "=", ctx.upc)
      .where("status", "=", "resolved")
      .where("id", "!=", ctx.itemId)
      .orderBy("updated_at", "desc")
      .limit(1)
      .executeTakeFirst();
    const filedName = filed ? displayName(filed) : null;
    if (filedName) {
      await ctx.db
        .updateTable("core_scan_inbox_items")
        .set({
          suggested_name: filedName,
          suggested_manufacturer: filed!.suggested_manufacturer,
          suggested_metadata: identityMeta({ source: "workspace", code_type: "store-code" }) as never,
          ai_confidence: "0.8",
          ai_notes: STORE_CODE_FILED_NOTE,
          ai_suggested_at: new Date(),
          updated_at: new Date(),
        })
        .where("id", "=", ctx.itemId)
        .execute();
      return;
    }
    if (hasScanPhoto && (await nameFromPhoto(ctx, { note: STORE_CODE_PHOTO_NOTE, meta: { code_type: "store-code" } })).named) return;
    await ctx.db
      .updateTable("core_scan_inbox_items")
      .set({
        ai_confidence: "0",
        ai_notes: STORE_CODE_WORDS,
        // The card reads code_type to say WHAT this is in the name slot, in
        // place of "couldn't identify": the classification is the server's,
        // and the web must not carry a second copy of the prefix table.
        suggested_metadata: sql`coalesce(suggested_metadata, '{}'::jsonb) || '{"code_type":"store-code"}'::jsonb` as never,
        ai_suggested_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", ctx.itemId)
      .execute();
    return;
  }

  // 0c. Identifier-decoder dispatch (VIN today). A scanned code whose SHAPE a
  // registered decoder claims — a 17-char door-jamb VIN — is decoded against its
  // own source (NHTSA vPIC) and used to NAME + FILL the item, exactly as a
  // scanned UPC mints a part. The registry's matches() IS the dispatcher: a
  // UPC/EAN is digits and a VIN is 17 alnum (no I/O/Q), so they never collide —
  // the UPC barcode path below is completely untouched. See
  // docs/design-decisions/vin-decode.md §4 (scan-first flagship).
  const decoder = findDecoder(ctx.upc);
  if (decoder) {
    await enrichViaDecoder(ctx, decoder.id, (code) => decoder.decode(code));
    return;
  }

  // 1a. Per-tenant cache first (local, fastest). force → skip straight to
  // a live lookup (rerun must actually re-ask the providers).
  const tenantRow = ctx.force
    ? undefined
    : await ctx.db
        .selectFrom("core_scan_barcode_cache")
        .selectAll()
        .where("upc", "=", ctx.upc)
        .executeTakeFirst();

  let cacheVal: BarcodeCacheValue | null = tenantRow
    ? {
        found: tenantRow.found,
        source: tenantRow.source,
        title: tenantRow.title,
        brand: tenantRow.brand,
        model: tenantRow.model,
        description: tenantRow.description,
        category: tenantRow.category,
        image_url: tenantRow.image_url,
        raw: tenantRow.raw as Record<string, unknown>,
      }
    : null;

  // 1b. Cross-tenant cache — if THIS tenant hasn't seen the UPC but another
  // tenant already resolved it, reuse that (zero API quota) and mirror it down
  // into the tenant cache so future local scans skip the meta round-trip.
  if (!cacheVal && !ctx.force) {
    const global = await platform()
      .sharedCache.get<BarcodeCacheValue>(BARCODE_NS, ctx.upc)
      .catch(() => null);
    if (global) {
      cacheVal = global;
      await writeTenantCache(ctx, global).catch(() => {});
    }
  }

  // A hit is cached with no expiry, so a test entry cached before it was refused
  // would name this code in every workspace for ever. Ask again: the answer
  // replaces it in both caches.
  if (cacheVal?.found && isCatalogTestEntry({ title: cacheVal.title, brand: cacheVal.brand })) cacheVal = null;

  let hit: BarcodeHit | null = null;
  let rateLimited = false;
  let lookupUnreachable = false;
  if (cacheVal) {
    if (!cacheVal.found) {
      // Cached definitive miss — nothing to do.
      await ctx.db
        .updateTable("core_scan_inbox_items")
        .set({ ai_suggested_at: new Date(), updated_at: new Date() })
        .where("id", "=", ctx.itemId)
        .execute();
      return;
    }
    hit = {
      source: cacheVal.source as BarcodeHit["source"],
      title: cleanListingTitle(cacheVal.title ?? ""),
      brand: cacheVal.brand,
      model: cacheVal.model,
      description: cacheVal.description,
      category: cacheVal.category,
      image_url: cacheVal.image_url,
      raw: cacheVal.raw,
      ...decodedOf(cacheVal.raw),
    };
    // A stray product-catalog answer for an ISBN, cached before the book
    // catalog was asked (#3162), is not served again: a HIT is cached with no
    // expiry, so without this a junk "Fit Shake" for a book's ISBN would stand
    // in every workspace for ever. The book's answer replaces it in both
    // caches. When no book source knows the ISBN the stray stands, stamped, so
    // the book catalog is asked again once a day, not on every scan. An advert
    // a book catalog answered with is treated the same way.
    if (codeClass.type === "isbn" && (!isBookSource(hit.source) || !answerAgreesWithCode(ctx.upc, hit))) {
      // `__no_book_at`, not the earlier `__book_checked_at`: that stamp was
      // written while an unreachable catalog read as absent (one afternoon,
      // 2026-09-17), so every entry carrying it was stamped under a false
      // premise. A key nobody reads any more is how they stop counting; the
      // next read asks the catalog again instead of waiting out the day.
      const checkedAt = Number((cacheVal.raw as { __no_book_at?: number } | null)?.__no_book_at ?? 0);
      if (!checkedAt || Date.now() - checkedAt > CACHE_REVALIDATE_MS) {
        // Unreachable is not absent: a catalog that could not be asked leaves
        // the entry unstamped, so the next read asks again.
        const book = await resolveIsbn(codeClass.code).catch((err: unknown) => (err instanceof BookDoorUnavailable ? undefined : null));
        if (book) {
          hit = { ...book, raw: { ...book.raw, displaced: { source: cacheVal.source, title: cacheVal.title } } };
          await cacheHit(ctx, hit).catch(() => {});
        } else if (book === null) {
          await stampBookChecked(ctx, cacheVal).catch(() => {});
        }
      }
      // The stray never stands (#3674): an ISBN is a book, so a product
      // catalog's answer for one is not this item, book or no book.
      if (hit && !answerAgreesWithCode(ctx.upc, hit)) hit = null;
    }
    // Stale-while-revalidate: serve instantly, re-check a day-old (or legacy
    // unstamped) entry in the background so corrections propagate everywhere.
    const fetchedAt = Number((cacheVal.raw as { __fetched_at?: number } | null)?.__fetched_at ?? 0);
    if (!fetchedAt || Date.now() - fetchedAt > CACHE_REVALIDATE_MS) {
      void revalidateStaleHit(ctx, withBrandPrefix(cacheVal.title, cacheVal.brand)).catch(() => {});
    }
  } else if (
    codeClass.type === "upc" ||
    (codeClass.type === "isbn" && /^(978|979)[0-9]{10}$/.test(ctx.upc.replace(/\D/g, "")))
  ) {
    // UPC/EAN — OR a scanned book's ISBN-13, which IS an EAN-13. Both resolve
    // through the box resolver chain, so books now hit the local Open Library
    // mirror (free, instant, offline) and CDs/vinyl hit the MusicBrainz mirror,
    // instead of leaning on the live APIs. A miss on an ISBN still asks the live
    // Open Library API (a brand-new book not yet in the mirror).
    // The chain, and for an ISBN the book catalog too, decided in one place
    // (catalog-answer.ts) that a check without a scan can ask as well.
    const answer = await catalogAnswerForCode(ctx.upc, ctx.orgId);
    hit = answer.hit;
    // Throttled, refused, or could not be asked: the code is UNRESOLVED, not
    // absent. All three ride the retry path below and none is cached.
    if (answer.rateLimited) rateLimited = true;
    if (answer.lookupUnreachable) lookupUnreachable = true;
    // Cache a HIT or a DEFINITIVE MISS — both durable — to BOTH the tenant and
    // the cross-tenant cache. A `rate_limited` or `unavailable` outcome is
    // unresolved, not absent, so a later scan must retry; the writer's type
    // refuses them (durableOutcome is the only way to one). That mis-cache
    // was the bug that made real products — yarn — permanently un-findable
    // once the shared upcitemdb trial throttled us; and `unavailable` was
    // being cached as a miss until 2026-09-17, against a comment on the type,
    // so a refused key or a catalog outage negative-cached every code scanned
    // in it. A comment asked; the type refuses.
    const durable = durableOutcome(answer.result);
    if (durable) await cacheDurable(ctx, durable, answer.bookAfterMiss ? null : hit);
    // A book the live catalog found after the chain missed is cached over the
    // miss the chain just wrote, so the next scan of it asks nobody.
    if (answer.bookAfterMiss && hit) await cacheHit(ctx, hit);
  } else if (codeClass.type === "isbn") {
    // An ISBN-10 (manual entry — a scanned book is the ISBN-13 EAN handled above).
    // The live Open Library API. A book catalog that could not be asked is
    // unresolved, and retries; web search never names a book.
    hit = await resolveIsbn(codeClass.code).catch((err: unknown) => {
      if (err instanceof BookDoorUnavailable) rateLimited = lookupUnreachable = true;
      return null;
    });
    if (hit) await cacheHit(ctx, hit);
  } else if (codeClass.type === "asin") {
    // A real Amazon ASIN → best-effort product-page title. Amazon often blocks
    // automation, so a miss falls through to web search (which finds the listing).
    hit = await resolveAsin(codeClass.code).catch(() => null);
  }
  // url / unknown → no dedicated lookup; hit stays null → web search below.

  if (!hit) {
    // Catalog DBs have nothing — fall back to web search (what a person
    // does: search the UPC, read the name off the agreeing results).
    const web = await resolveBarcodeViaWebSearch(ctx.orgId, ctx.upc, ctx.hint, ctx.userId).catch(() => null);

    // READ THE LABEL BEFORE TRUSTING A GUESS.
    //
    // A bare UPC looks like a phone number to a search engine, so a code with no
    // product page reliably surfaces phone-directory SEO. That is how a pack of
    // Harbor Freight silicone ties became "411 - White Pages | Find Phone Numbers":
    // the search "succeeded", so the PHOTO — which has "24in Silicone Ties" printed
    // across it in the largest text on the card — was never asked to identify the
    // item at all. It was only consulted afterwards as a cross-CHECK, and the
    // cross-check is deliberately conservative, so it hedged.
    //
    // The photo of the thing itself is better evidence than a web search of a naked
    // number. So when nothing corroborates the web name and we HAVE a photo, the
    // photo identifies the item and the web name is demoted to a hint. This is
    // heuristic-first applied honestly: read what's in front of you.
    const photoVerdict = web && !web.corroborated ? await nameFromPhoto(ctx) : null;
    if (photoVerdict?.named) {
      // The photo named it. Deliberately NOT caching anything: an uncorroborated
      // web name must not enter even the tenant cache, or the next scan of this UPC
      // resolves to the junk again.
      await reassertLockedImage();
      return;
    }

    // A junk "name" ("Unknown Item" / "XXXXXXXX") means the web couldn't identify
    // it either — DON'T accept it as a result. Fall through to the photo/manual
    // path with no name, so it never gets shown as valid or image-searched.
    const holdWeb =
      !!web &&
      !isJunkName(web.name) &&
      shouldHoldWebName({
        corroborated: web.corroborated,
        hasScanPhoto,
        codeType: codeClass.type,
        // The photo escape below is a promise that the cross-check will correct
        // a wrong guess. When vision never ran, nothing ever will.
        photoCheckWillRun: photoVerdict?.visionRan ?? false,
      });
    // Unreachable is not absent: with a catalog not yet asked, a held guess must
    // not end the row. It goes on to the retry below, which asks again (#9305).
    if (holdWeb && !rateLimited) {
      // Blank beats wrong, at the DISPLAY layer too. The cache gate below has
      // always refused to store an uncorroborated web title — but that same
      // guess used to be WRITTEN AS THE ROW'S NAME at confidence 0.2 in two
      // shapes of the same trap:
      //  · no scan photo, so nothing ever cross-checked it (the hardware-wedge
      //    path — "411 - White Pages" on the row is worse than a blank row);
      //  · a NON-PRODUCT code (a serial / asset tag): no catalog can ever
      //    corroborate it, and the photo cross-check is deliberately
      //    conservative, so a search of the bare number surfaced an unrelated
      //    product that then survived the hedge (a shipping-label serial coming
      //    back as women's boots). The photo — which nameFromPhoto above
      //    already got first shot at — is the identifier there, never the web.
      // Hold the name in metadata as a hint; say why it's blank. The card
      // offers it as a tap, so it reads like a product, not a listing
      // (productTitle: the shop's name and the engine's cut off the end).
      const heldName = withBrandPrefix(productTitle(web.name), web.brand);
      await ctx.db
        .updateTable("core_scan_inbox_items")
        .set({
          suggested_metadata: identityMeta({
            source: "web-search",
            method: web.method,
            held_name: heldName,
            held_reason: "uncorroborated",
          }) as never,
          ai_confidence: "0.2",
          ai_notes:
            codeClass.type === "unknown"
              ? `“${ctx.upc}” reads as a serial or asset code, not a product barcode, so the web guess “${heldName}” wasn't trusted — left blank. The photo (or a typed name) is what identifies it.`
              : `Web search suggested “${heldName}” but nothing corroborated it — left blank. Add a photo or type a name to pin it down.`,
          ai_suggested_at: new Date(),
          updated_at: new Date(),
        })
        .where("id", "=", ctx.itemId)
        .execute();
      await reassertLockedImage();
      return;
    }
    if (web && !holdWeb && !isJunkName(web.name)) {
      // Same pending gate as a catalog hit (below): a web-search name is the
      // WEAKEST source, so when a scan photo exists, hold it at "checking…" until
      // crossCheckScanPhoto confirms or corrects it — a spurious listing must not
      // flash confidently in the moment of scan.
      const webGate = hasScanPhoto;
      const replacedByWeb = webGate ? await identityBeforeCandidate(ctx) : undefined;
      await ctx.db
        .updateTable("core_scan_inbox_items")
        .set({
          suggested_name: withBrandPrefix(web.name, web.brand),
          suggested_manufacturer: web.brand,
          suggested_sku: web.sku,
          catalog_image_url: await agreeingCatalogUrl(ctx, web.imageUrl, web.name),
          suggested_metadata: identityMeta({
            source: "web-search",
            method: web.method,
            category: web.category,
            entity_type: web.entityType,
            ...(web.series ? { series: web.series } : {}),
            ...(parsePackSize(web.name) ? { pack_size: parsePackSize(web.name) } : {}),
            ...(webGate
              ? {
                  photo_check_pending: true,
                  pending_confidence: String(web.confidence),
                  pending_notes: web.evidence,
                  ...(replacedByWeb ? { pending_replaced: replacedByWeb } : {}),
                }
              : {}),
          }) as never,
          ai_confidence: webGate ? "0.5" : String(web.confidence),
          ai_notes: webGate ? PHOTO_CHECK_NOTE : web.evidence,
          ai_suggested_at: new Date(),
          updated_at: new Date(),
        })
        .where("id", "=", ctx.itemId)
        .execute();
      // Promote both caches to the web-search resolution. Use an upsert (not a
      // bare UPDATE) because on a rate-limited path no tenant row exists yet.
      //
      // ONLY A CORROBORATED NAME MAY BE CACHED — and only a corroborated name may
      // go CROSS-WORKSPACE.
      //
      // The shared cache is the Barcode Intelligence DB: whatever lands there
      // becomes the answer for *the next workspace to scan this UPC*. Promoting an
      // uncorroborated DuckDuckGo guess into it means one person's bad scan is
      // silently everybody's bad scan, with a TTL measured in days. That is exactly
      // the poisoning the resolver is supposed to be immune to. "411 - White Pages"
      // was one scan away from being the canonical name of a Harbor Freight part
      // for every workspace on this instance.
      //
      // Not caching it locally either: a guess in the tenant cache just means the
      // next scan of the same code re-serves the same junk instead of getting
      // another (possibly better) look at it.
      if (web.corroborated) {
        const webValue: BarcodeCacheValue = {
          found: true,
          source: "web-search",
          title: web.name,
          brand: web.brand,
          model: web.sku,
          description: null,
          category: web.category,
          image_url: web.imageUrl,
          raw: stampFetchedAt({}),
        };
        await writeTenantCache(ctx, webValue).catch(() => {});
        await platform()
          .sharedCache.put(BARCODE_NS, ctx.upc, webValue, GLOBAL_MISS_TTL_SEC)
          .catch(() => {});
      }
      // Detached for the same reason as the provider-image download below: the
      // URL is on the row, the card renders it, the file is bookkeeping.
      if (web.imageUrl && !lockedImg) void downloadCatalogImage(ctx, web.imageUrl).catch(() => {});
      // A web-search title is the weakest source (a UPC search can surface a
      // SPURIOUS listing — e.g. a J-Link probe coming back as a power supply). If
      // the user gave us a photo, let it arbitrate: the cross-check replaces the
      // name outright when the photo unambiguously shows a different product.
      void crossCheckScanPhoto(ctx.orgId, ctx.itemId, web.name).catch((e) =>
        console.error("[core-scan] web-search cross-check threw:", (e as Error).message),
      );
      await reassertLockedImage();
      return;
    }
    // Nothing from the barcode or web. Before giving up to manual entry, if the
    // user gave us a photo, NAME it from the photo — the vision read routinely
    // nails what the catalogs missed (a museum-gift souvenir, a foreign-language
    // book edition). Only on a genuine miss, not a transient rate-limit (which
    // should retry the lookup, not burn a vision call).
    if (!rateLimited && (await nameFromPhoto(ctx)).named) return;
    // Nothing resolved. Distinguish a genuine miss (catalogs + web search all
    // came up empty — fill in manually) from a transient rate-limit (the
    // catalog was throttled and web search didn't save us — a re-scan should
    // retry, and we deliberately left the cache untouched so it can).
    //
    // Hand the promise to something that outlives this request — but exactly one
    // owner per row: the worker's own runs are already inside the chain (its
    // still-throttled endings ride core-queue's backoff, and enqueuing from one
    // would fan a stuck row into a widening tree), and a USER's re-run must
    // re-arm the retry only when no chain is live. The `retry_queued` marker is
    // that "a chain is live" bit: set here beside rate_limited, released by a
    // successful identify or by the worker's own endings. Without the re-arm, a
    // forced re-run that hit the throttle after the chain died re-wrote the
    // "trying again" promise with nothing behind it — the original reported bug,
    // one button-press away.
    let armRetry = false;
    if (rateLimited && !ctx.fromRetryWorker) {
      const metaRow = await ctx.db
        .selectFrom("core_scan_inbox_items")
        .select("suggested_metadata")
        .where("id", "=", ctx.itemId)
        .executeTakeFirst();
      armRetry = !(metaRow?.suggested_metadata as { retry_queued?: boolean } | null)?.retry_queued;
    }
    await ctx.db
      .updateTable("core_scan_inbox_items")
      .set({
        ai_notes: rateLimited
          ? retryNote(0, undefined, lookupUnreachable ? "unreachable" : "busy")
          : "No catalog hit for this barcode, and web search turned up nothing. Fill in manually.",
        // On a rate-limit, leave ai_suggested_at NULL (reads as unfinished) AND
        // tag the row so the client shows a distinct "retrying" state and paces
        // an auto-retry. The lookup wasn't cached, so retrying once the go-upc /
        // upcitemdb gate frees will resolve it — no need to re-scan the item.
        //
        // MERGE, emphatically. This used to REPLACE the whole bag with
        // `{rate_limited:true}` — so a provider being throttled for a moment
        // deleted the row's receipt_group_id (the line fell out of its receipt),
        // its import_provenance (the re-import dedupe key, so it duplicated
        // forever), the user's box_state/reviewed/keep_grouped, everything. A
        // transient outage must not be a data-loss event.
        ...(rateLimited
          ? {
              suggested_metadata: mergeMeta(
                {
                  rate_limited: true,
                  ...(lookupUnreachable ? { lookup_unreachable: true } : {}),
                  ...(armRetry ? { retry_queued: true } : {}),
                },
                lookupUnreachable ? [] : ["lookup_unreachable"],
              ) as never,
            }
          : { ai_suggested_at: new Date() }),
        updated_at: new Date(),
      })
      .where("id", "=", ctx.itemId)
      .execute();
    if (armRetry) {
      await enqueueRetryLookup({
        orgId: ctx.orgId,
        itemId: ctx.itemId,
        upc: ctx.upc,
        orgSlug: ctx.orgSlug,
      }).catch((e) => console.error("[core-scan] could not queue a retry:", (e as Error).message));
    }
    return;
  }

  // A short barcode (EAN-8 / UPC-E / a store-local or truncated code, < 12
  // digits) is far more collision-prone than a full UPC-A/EAN-13: the global
  // catalogs can return a confidently-wrong product that merely shares the digits
  // (the classic Trader Joe's store-code mismatch — an 8-digit code resolving to
  // an unrelated item). Flag these so the user double-checks instead of trusting
  // blindly, and damp the confidence so nothing auto-commits on a shaky match.
  // "Short" is the contract's word (isShortBarcode, 6..11 pure digits): the
  // same predicate the card's doubt reads, so the flag and the sentence
  // cannot drift apart (#3057).
  // One person's word on the barcode network (#3769) is shown the same way: the
  // name is there, and the card asks for a look before it is trusted.
  const verdict = hitVerdict(hit, codeClass, provenanceLabel(hit));
  const lowTrust = verdict.lowTrust;

  // 2. Stash the catalog image URL on the row immediately; the
  // actual file download happens next and may take a moment.
  // Suggested_metadata carries the source + raw payload so the
  // confirm step has access to the full provider response.
  // The confidence + provenance note this hit resolves to ONCE confirmed. When a
  // scan photo exists we don't show these yet — we hold at a damped "checking…"
  // state and stash the confirmed values so crossCheckScanPhoto can restore them
  // if the photo agrees (or override them if it doesn't).
  const confirmedConfidence = verdict.confidence;
  // Provenance: a box-resolver result that came from the shared Barcode
  // Intelligence DB (cache or OFF mirror) returns resolver.cache==="hit" — it
  // resolved instantly from BIdb, NOT a live provider call. Surface that as
  // "BIdb / go-upc" so an instant hit doesn't read as a live go-upc fetch.
  // Provenance only. The short-barcode doubt is the row's STATE (low_trust),
  // rendered by every surface through the contract's scanDoubtWords while
  // it is open and retired by "Looks fine"; baked into the note it outlived
  // that tap and kept telling a person who had just said "looks fine" to
  // double-check (#3057).
  const confirmedNotes = verdict.notes;
  // Gate the hit behind the photo cross-check only when there's a photo to check
  // AND a real product name to verify.
  const gateOnPhoto = hasScanPhoto && !!hit.title;
  const replacedByHit = gateOnPhoto ? await identityBeforeCandidate(ctx) : undefined;

  // A book. The ISBN is a decodable identifier, so its hit carries a semantic
  // bag the way a VIN decode does: `decoded` is what the matchmaker's role-fill
  // reads (a field declaring decode:author receives the author, the one
  // declaring identifier:isbn receives the ISBN), and the same bag rides in
  // `fields` for the commit. The name is the BOOK'S title: prefixing the
  // publisher as a brand is how a scan read "Mariner Books The Hobbit: or,
  // There and Back Again" over blank Author / Year / ISBN fields (2026-09-12).
  const isbnFields = codeClass.type === "isbn" && hit.title ? await isbnFieldsForHit(codeClass.code, hit) : null;
  const decodedTitle = typeof isbnFields?.title === "string" ? isbnFields.title : null;
  // A bag fetched live for a hit that arrived without one (a product-catalog
  // or cached hit) is kept with the hit, so the next scan of this book does
  // not ask Open Library again and cannot lose the author to a throttle.
  if (isbnFields && !hit.fields && typeof isbnFields.author === "string") {
    hit = { ...hit, fields: isbnFields, decoder_id: hit.decoder_id ?? ISBN_DECODER_ID };
    await cacheHit(ctx, hit);
  }
  // What a food contains is Open Food Facts' own record, and a food another
  // catalog named arrives without it: behind the box resolver, Nutella and
  // an Oreo said nothing (#7804). Asked once and kept with the hit the same
  // way, so an answer of none is not asked again.
  if (!isbnFields && codeClass.type === "upc" && hit.title && asksOpenFoodFacts(hit)) {
    const tags = await openFoodFactsTags(codeClass.code);
    if (tags) {
      hit = { ...hit, raw: { ...hit.raw, ...tags } };
      await cacheHit(ctx, hit);
    }
  }

  await ctx.db
    .updateTable("core_scan_inbox_items")
    .set({
      suggested_name: isbnFields ? decodedTitle || hit.title : withBrandPrefix(hit.title || null, hit.brand),
      suggested_manufacturer: hit.brand,
      suggested_sku: hit.model,
      catalog_image_url: await agreeingCatalogUrl(ctx, hit.image_url, hit.title),
      suggested_metadata: identityMeta({
        source: hit.source,
        category: hit.category,
        description: hit.description,
        raw: hit.raw,
        low_trust: lowTrust || undefined,
        // The name and the pictures are one listing's: a colour only that name
        // states never sets that listing's own picture aside (picture-agrees.ts).
        ...(hit.title && listingImages(hit).length
          ? {
              name_from_listing: { name: withBrandPrefix(hit.title || null, hit.brand), images: listingImages(hit) },
              listing_images_tried: [] as string[],
            }
          : {}),
        ...allergenMeta(hit.raw),
        // `decoded` is the role-fill's bag (title included, for a field that
        // declares decode:title); `fields` is the by-name bag the commit lands
        // on the record's metadata, so the title stays out of it: the name
        // already carries it.
        ...(isbnFields
          ? {
              decoded: { decoder_id: hit.decoder_id ?? ISBN_DECODER_ID, fields: isbnFields },
              fields: Object.fromEntries(Object.entries(isbnFields).filter(([k]) => k !== "title")),
            }
          : {}),
        // Multipack read off the title ("WD-40 2 Pack") — carried to the entity.
        ...(parsePackSize(hit.title) ? { pack_size: parsePackSize(hit.title) } : {}),
        // The pending-check bag: the values to restore when the photo confirms.
        ...(gateOnPhoto
          ? { photo_check_pending: true, pending_confidence: confirmedConfidence, pending_notes: confirmedNotes, ...(replacedByHit ? { pending_replaced: replacedByHit } : {}) }
          : {}),
      }) as never,
      // Damp the confidence + say we're checking, until the photo cross-check lands.
      ai_confidence: gateOnPhoto ? "0.5" : confirmedConfidence,
      ai_notes: gateOnPhoto ? PHOTO_CHECK_NOTE : confirmedNotes,
      ai_suggested_at: new Date(),
      updated_at: new Date(),
    })
    .where("id", "=", ctx.itemId)
    .execute();

  // 3. Download the catalog image into core-files - DETACHED. The provider's
  // image comes from the SAME catalog record as the title, so when it's real it
  // is the most authoritative picture for this code — better than any search.
  //
  // Detached because the response does not need the FILE: catalog_image_url is
  // already written on the row above, and the card renders a remote URL
  // directly (a third of a real inbox displays exactly that way). Awaiting the
  // download meant a 4ms cache hit still paid an external image server's
  // latency before the scanner saw the name - the largest single cost on the
  // measured hot path (2026-08-01: 0.76s total, most of it here). The stored
  // copy still lands seconds later for permanence; the poll picks it up.
  // Skipped entirely under a user lock (the download would be un-pointed
  // immediately by the reassert below).
  const providerImg = catalogImageUrlOrNull(hit.image_url);
  if (providerImg && !lockedImg) void downloadListingPicture(ctx).catch(() => {});
  // A user-locked catalog image wins over the provider's — restore it (the hit
  // write above clobbered the url + dropped the lock).
  await reassertLockedImage();

  // No real provider image (absent, or a stock "no image" placeholder we just
  // refused) → derive one from the TITLE we're showing. The card's title+image
  // pair is the user's eyeball-verification UI, so the image must be the answer
  // to the displayed name — and it must arrive in the same second (search+rank
  // measures ~500ms, detached, while the title is already on screen). Every
  // path that CORRECTS a title already routes through this same refresh; this
  // closes the first-pass hole (the Buc-ee's mug: placeholder stored, user's
  // own photo buried, correct images one search away).
  if (!providerImg && hit.title) {
    void refreshCatalogImageByName(ctx.orgId, ctx.itemId, hit.title, hit.brand ?? null).catch((e) =>
      console.error("[core-scan] first-pass image-by-name failed:", (e as Error).message),
    );
  }

  // 3b. On an explicit RE-RUN, the resolver's image can be stale even when the
  // title is right — go-upc corrects titles but keeps the original (wrong)
  // product's photo, so a UPC fixed in the Barcode Intelligence DB resolves to
  // the correct NAME but the WRONG picture (the field "Pinecil" case: ribbon-
  // cable image, Pinecil name). The photo cross-check can't catch it (name now
  // matches the user's photo), so re-search the image by the resolved name and
  // let it override. Force-only (don't churn first-pass images); detached.
  if (ctx.force && hit.title) {
    void refreshCatalogImageByName(ctx.orgId, ctx.itemId, hit.title, hit.brand ?? null).catch((e) =>
      console.error("[core-scan] catalog refresh on re-run failed:", (e as Error).message),
    );
  }

  // 4. Cross-check the resolved name against the user's scan photo (#3d) — catches
  // a confidently-wrong barcode (store-local/reused code → unrelated product) that
  // the catalog lookup can't. Detached + best-effort: the named item is already
  // written; a clear mismatch flags asynchronously. No-op without a scan photo.
  if (hit.title) {
    void crossCheckScanPhoto(ctx.orgId, ctx.itemId, hit.title).catch((e) =>
      console.error("[core-scan] photo cross-check failed:", (e as Error).message),
    );
  }

  // 5. THIN HIT → enrich + feed BIdb. A bare category name ("Bourbon"), usually
  // from a light Open*Facts mirror entry that's technically right but sparse, is a
  // STARTING POINT — not the finished answer. When the name omits the brand (it's
  // a category, not the product), web+AI builds the full title and we write it
  // back to the Barcode Intelligence DB so it SUPERSEDES the thin entry for every
  // future scan, any instance — "enrichen our DB once we process it the first
  // time." Detached + best-effort; resolveBarcodeViaWebSearch is internally
  // AI-gated, and once the write-back lands the next resolve isn't thin → no loop.
  // Thin hit → enrich. ALSO when the user flagged it wrong (re-derive), asked to
  // enrich it (fill in detail), gave a research HINT (a targeted correction like
  // "it's 1 unit, not 96 packs" — re-identify folding the hint in), or the provider
  // title is non-English (re-identify prefers English): run the web identify
  // regardless of thin-ness.
  if (ctx.wrong || ctx.enrich || ctx.hint || isThinHit(hit) || looksNonEnglish(hit.title)) {
    void enrichThinHit(ctx, hit).catch((e) =>
      console.error("[core-scan] thin-hit enrich failed:", (e as Error).message),
    );
  }
}

/**
 * Enrich a scanned item via a registered identifier decoder (VIN today). The
 * scan-path twin of the POST /decode endpoint: it shares the SAME tenant decode
 * cache + discipline (hit/partial cached forever, miss TTL'd, `unavailable`
 * never cached → the next scan retries), then maps the decode onto the inbox
 * row so the minted record is named + pre-filled. GENERIC: it reads the
 * decoder's flat semantic bag (year/make/model/…) and stamps it; the target
 * kind's fields are filled BY ROLE downstream (matchItem's decode-fill pass),
 * so core-scan stays domain-agnostic. Bounded by the caller's ~12s enrich race;
 * the vPIC lookup has its own 12s timeout, so a slow provider finishes detached
 * exactly like a barcode overrun.
 */
export async function enrichViaDecoder(
  ctx: EnrichContext,
  decoderId: string,
  decode: (code: string) => Promise<import("./identifier-registry.js").DecodeResult>,
): Promise<void> {
  const key = decodeCacheKey(ctx.upc);
  const cached = ctx.force ? null : await readDecodeCache(ctx.db, decoderId, key);
  const result = cached ?? (await decode(ctx.upc));
  if (!cached) await writeDecodeCache(ctx.db, decoderId, key, result).catch(() => {});

  if (result.outcome === "unavailable") {
    // Provider timeout/outage — NOT a durable miss (nothing was cached). Leave
    // ai_suggested_at NULL so the item reads as unfinished + the client paces an
    // auto-retry, mirroring a rate-limited barcode. A re-scan / rerun re-asks.
    await ctx.db
      .updateTable("core_scan_inbox_items")
      .set({
        ai_notes: "Decode service is unavailable — retrying automatically in a moment.",
        suggested_metadata: sql`coalesce(suggested_metadata, '{}'::jsonb) || '{"decode_unavailable":true}'::jsonb` as never,
        updated_at: new Date(),
      })
      .where("id", "=", ctx.itemId)
      .execute();
    return;
  }

  if (result.outcome === "miss") {
    await ctx.db
      .updateTable("core_scan_inbox_items")
      .set({
        ai_confidence: "0",
        ai_notes: "Couldn't decode this code — check for typos, or name it manually.",
        ai_suggested_at: new Date(),
        updated_at: new Date(),
      })
      .where("id", "=", ctx.itemId)
      .execute();
    return;
  }

  // hit / partial — name + fill. The decoded semantic bag rides in
  // suggested_metadata in TWO forms: `decoded` (the structured provenance record
  // matchItem's role-fill reads) AND merged into `fields` (the generic vendor-
  // path bag the commit lands onto the entity's metadata). The decoder's `make`
  // maps to the item's native manufacturer suggestion; its `model` to the native
  // model lift on commit. Everything is provenance-noted, never authoritative.
  const fields = result.fields ?? {};
  const make = typeof fields.make === "string" ? fields.make : typeof fields.manufacturer === "string" ? fields.manufacturer : null;
  const model = typeof fields.model === "string" ? fields.model : null;
  // A decoder may CORRECT the identifier it was handed (the VIN decoder repairs a
  // scanner's stray leading character and proves the repair with the check digit).
  // Write the corrected code back to the row: otherwise the item keeps the mangled
  // scan as its identifier forever — a VIN that exists nowhere — and every
  // downstream surface (the barcode chip, the sanity-check link, the value that
  // lands on the entity at commit) quotes it.
  const corrected =
    typeof fields.vin === "string" && fields.vin && fields.vin !== ctx.upc
      ? fields.vin
      : null;
  const name = (result.title && result.title.trim()) || corrected || ctx.upc;
  const provenanceNote = `Decoded from ${result.provenance ?? "the identifier"}${
    result.note ? ` — ${result.note}` : ""
  } (double-check).`;
  await ctx.db
    .updateTable("core_scan_inbox_items")
    .set({
      suggested_name: name,
      suggested_manufacturer: make,
      ...(corrected ? { barcode_text: corrected } : {}),
      // Already merged, but it never cleared its OWN stale keys — a re-decode of a
      // corrected code left the previous VIN's `decoded`/`fields` half-overlaid.
      suggested_metadata: identityMeta({
        source: `decoder:${decoderId}`,
        entity_type: findDecoder(ctx.upc)?.entityType ?? "asset",
        decoded: { decoder_id: decoderId, fields },
        ...(model ? { model } : {}),
        fields,
      }) as never,
      ai_confidence: result.outcome === "hit" ? "0.9" : "0.6",
      ai_notes: provenanceNote,
      ai_suggested_at: new Date(),
      updated_at: new Date(),
    })
    .where("id", "=", ctx.itemId)
    .execute();
}

/** A resolver hit worth enriching: a brand exists but the NAME omits it (a bare
 *  category like "Bourbon"), or a very short name from a light crowdsourced mirror
 *  (Open*Facts). A name that already carries its brand is left alone. */
function isThinHit(hit: BarcodeHit): boolean {
  const title = hit.title?.trim() ?? "";
  if (!title) return false;
  const brand = hit.brand?.trim() ?? "";
  if (brand.length >= 2 && title.toLowerCase().includes(brand.toLowerCase())) return false;
  const words = title.split(/\s+/).filter(Boolean);
  const LIGHT = new Set([
    "openfoodfacts",
    "openproductsfacts",
    "openbeautyfacts",
    "openpetfoodfacts",
    "openlibrary",
    "musicbrainz",
  ]);
  return (brand.length >= 2 && words.length <= 3) || (LIGHT.has(hit.source) && words.length <= 2);
}

/** May an UNCORROBORATED web-search name be written as the row's
 *  `suggested_name` at all, or must it be HELD as a metadata hint?
 *
 *  Blank beats wrong. Two cases hold:
 *   · no scan photo — nothing can ever cross-check the guess, so a spurious
 *     listing would sit on the row looking authoritative;
 *   · a code that isn't a product barcode ("unknown": a serial, an asset tag) —
 *     no catalog can EVER corroborate it, web search of the bare number
 *     reliably surfaces an unrelated product, and the photo cross-check is
 *     conservative by design, so the junk survived the hedge. The photo is the
 *     identifier for these; the web result is at best a hint.
 *  A "url" code stays on the gated path: a product's marketing QR genuinely
 *  resolves to its product page, which corroboration can confirm. */
export function shouldHoldWebName(opts: {
  corroborated: boolean;
  hasScanPhoto: boolean;
  codeType: ScanCodeType;
  /** Can a vision cross-check still correct a wrong guess? False when the model
   *  never answered (no provider / not entitled / down). Defaults true so an
   *  older caller keeps the previous behaviour rather than silently tightening. */
  photoCheckWillRun?: boolean;
}): boolean {
  if (opts.corroborated) return false;
  if (opts.codeType === "unknown") return true;
  // Holding is skipped for a product-shaped code WITH a photo only because the
  // photo cross-check is expected to confirm or correct the guess. That is a
  // promise, not a fact: with AI down the check never runs, and the guess stands
  // as the item's name with nothing having verified it — which is how a monitor
  // serial came back named after a marine gas detector (2026-08-10). If nothing
  // can verify it, hold it. Classification alone is no longer trusted, because
  // the same incident showed a serial classifying as a product code.
  const canVerify = opts.hasScanPhoto && (opts.photoCheckWillRun ?? true);
  return !canVerify;
}

/** A name that is NOT a real identification — the web-search LLM's "I give up"
 *  output for a barcode with no usable results: an empty/"Unknown Item" string, a
 *  placeholder run of one character ("XXXXXXXX"), or something too short to be a
 *  product. These must never become the item's name or get image-searched. */
export function isJunkName(name: string | null | undefined): boolean {
  const n = (name ?? "").trim();
  if (!n) return true;
  const lc = n.toLowerCase();
  if (lc === "unknown" || lc === "unknown item" || lc === "unidentified" || lc === "n/a" || lc.startsWith("unknown ")) {
    return true;
  }
  const alnum = n.replace(/[^a-z0-9]/gi, "");
  if (alnum.length < 3) return true; // too short to be a product name
  if (/^(.)\1{3,}$/i.test(alnum)) return true; // a run of one char ≥4 (placeholder)
  // Artifacts of SEARCHING A BARE NUMBER, not identifications: a 12-digit UPC
  // looks like a phone number to a search engine, so a no-result code reliably
  // surfaces directory/lookup SEO. This is the structural class (query-shaped
  // titles), deliberately not a site blocklist — corroboration remains the
  // real guard; this just keeps the obvious artifacts out of the display floor.
  if (/white ?pages|yellow ?pages|reverse phone|phone number|caller.?id|area code|barcode (?:lookup|database|scanner|info)|upc (?:lookup|database|search)|\bgtin\b|ean (?:lookup|database)/i.test(lc)) {
    return true;
  }
  if (/^[\d(+][\d\s\-().+]{5,}$/.test(n)) return true; // the "name" IS a number — the query echoed back
  return namesATestEntry(n);
}

/** A provider sometimes returns a LOCALIZED title (go-upc handed back "Charmin
 *  Papel Higiénico Ultra Soft" for a US item). Treat a non-English-looking title
 *  as worth a web re-identify, which prefers English. Heuristic: accented Latin
 *  letters (Spanish/French/Portuguese/German/…) or any non-Latin script. An
 *  English-market name that legitimately carries an accent ("Nestlé") is safe —
 *  the re-identify just returns the same accented name and nothing changes. */

/** Web+AI-enrich a thin hit into a full product title, update the row, and feed
 *  the richer result back to BIdb (trusted actor → supersedes the thin entry).
 *  Only upgrades when the web result is genuinely FULLER + about the same product
 *  (shares the head noun) + reasonably confident — never replaces a hit with a
 *  shakier guess. Detached/best-effort. */
/** Tell the row that an explicitly-requested re-run considered a result and
 *  declined it. Best-effort: a note that fails to write must never turn a
 *  correct rejection into an error. */
async function sayRejected(
  ctx: EnrichContext,
  request: RejectedRequest,
  reason: RejectionReason,
): Promise<void> {
  await ctx.db
    .updateTable("core_scan_inbox_items")
    .set({ ai_notes: rejectionNote(request, reason), updated_at: new Date() })
    .where("id", "=", ctx.itemId)
    .execute()
    .catch((e) => console.error("[core-scan] could not record a rejection:", (e as Error).message));
}

async function enrichThinHit(ctx: EnrichContext, hit: BarcodeHit): Promise<void> {
  const thin = hit.title?.trim() ?? "";
  const web = await resolveBarcodeViaWebSearch(ctx.orgId, ctx.upc, ctx.hint, ctx.userId).catch(() => null);
  const enriched = web?.name?.trim();
  if (!web || !enriched || web.confidence < 0.5 || isJunkName(enriched)) return;
  // Only upgrade when the web result adds REAL SKU information — the package
  // size/spec (1.75 L / 750 mL / 12 ct / proof / net weight) or the brand — not
  // just more descriptive words. A longer-but-spec-less name ("…Frontier Whiskey"
  // with no size) is fluff and must NOT replace the thin name. The head-noun
  // share keeps it about the same product (not a hallucinated different one).
  const SPEC_RE =
    /\b\d+(?:\.\d+)?\s?(?:ml|cl|l|liter|litre|fl\.?\s?oz|oz|g|kg|mg|lb|ct|pk|pack|count|gal|qt|pt|proof|%)\b/i;
  const brandLc = (web.brand ?? hit.brand ?? "").trim().toLowerCase();
  const addsSpec = SPEC_RE.test(enriched) && !SPEC_RE.test(thin);
  const addsBrand =
    brandLc.length >= 2 && !thin.toLowerCase().includes(brandLc) && enriched.toLowerCase().includes(brandLc);
  const headNoun = thin.toLowerCase().split(/\s+/).find((w) => w.length >= 3) ?? "";
  const sameProduct = headNoun ? enriched.toLowerCase().includes(headNoun) : true;
  // A LOOSER same-product test for ENRICH mode: the user confirmed the product is
  // right, and a spelling fix ("stratosphere" → "Stratusphere") makes the strict
  // head-noun check fail. Accept if the enriched name still shares ANY significant
  // word from the thin one (the category noun "gin" survives a brand respelling),
  // which keeps "gin → gin" but rejects "gin → vodka".
  const thinWords = thin.toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  const sharesAnyWord = thinWords.length ? thinWords.some((w) => enriched.toLowerCase().includes(w)) : true;
  // Three acceptance bars (the >0.5 confidence gate above always stands):
  //   • WRONG   — the user says the identity is bad: adopt any confident result,
  //               same-product + adds-info gates dropped (it may be a new product).
  //   • ENRICH  — the user says the product is RIGHT but the listing is thin: keep
  //               the same product, accept a fuller name (a more complete name, or
  //               one that adds spec/brand). The identify is anti-fluff (#384), so
  //               "fuller" here means a better name for the same thing.
  //   • default — conservative auto-enrich: same product AND real SKU info only.
  const fuller = enriched.length > thin.length || addsSpec || addsBrand;
  // A non-English provider title replaced by an English one for the same product
  // is always an upgrade, even if it adds no new spec/brand.
  const langUpgrade = looksNonEnglish(thin) && !looksNonEnglish(enriched) && sharesAnyWord;
  // A brandless thin name that's really just a CATEGORY ("Whiskey", "Beer",
  // "Beverages" — an Open*Facts category row, not a product) gains a real brand
  // from the web identify ("Maker's Mark Bourbon Whisky"). That's a valid upgrade
  // even though the specific product shares NO word with the category: "Whiskey"
  // (the OFF spelling) vs Maker's "Whisky", "Beverages" vs anything. The same-word /
  // same-product guards exist to stop gin→vodka, but a *category* legitimately has
  // no word in common with its product — so when the thin name carried no brand and
  // the web result grounds it with a confident brand (UPC-searched, not invented),
  // accept on the brand-grounding alone.
  const thinHadNoBrand = !(hit.brand && hit.brand.trim().length >= 2);
  const categoryUpgrade = thinHadNoBrand && (addsBrand || addsSpec);
  if (ctx.wrong) {
    /* adopt */
  } else if (categoryUpgrade) {
    /* accept: a brandless category grounded with a real brand from the UPC search */
  } else if (ctx.hint) {
    // A targeted research-hint correction ("it's 1 unit, not 96 packs"): the
    // identify already folded the hint in. Accept a confident SAME-PRODUCT result
    // even if it's SHORTER — stripping a wrong "96 Packs" shortens but improves
    // the name, so the `fuller` bar must NOT apply. sharesAnyWord still guards
    // against the identify hallucinating a different product.
    if (!sharesAnyWord) return await sayRejected(ctx, "hint", "different-product");
  } else if (ctx.enrich) {
    if (!sharesAnyWord) return await sayRejected(ctx, "enrich", "different-product");
    if (!fuller) return await sayRejected(ctx, "enrich", "no-better");
  } else if (langUpgrade) {
    /* accept: English replacement of a localized provider title, same product */
  } else {
    if (!sameProduct || (!addsSpec && !addsBrand)) return;
  }

  await ctx.db
    .updateTable("core_scan_inbox_items")
    .set({
      suggested_name: enriched,
      ...(web.brand ? { suggested_manufacturer: web.brand } : {}),
      suggested_metadata: sql`coalesce(suggested_metadata, '{}'::jsonb) || ${JSON.stringify({
        enriched_from: thin,
        ...(web.category ? { category: web.category } : {}),
      })}::jsonb` as never,
      updated_at: new Date(),
    })
    .where("id", "=", ctx.itemId)
    .execute();

  // The name changed → the image probably should too (a generic "Whiskey" shelf
  // shot shouldn't survive a re-identify to "Maker's Mark"). Re-search by the new
  // name (brand-aware). Detached/best-effort.
  void refreshCatalogImageByName(ctx.orgId, ctx.itemId, enriched, web.brand ?? hit.brand ?? null).catch(() => {});

  // The caches must learn the fix too, or the NEXT scan of this UPC — in this
  // workspace (tenant cache) or any sibling on the instance (shared cache) —
  // resolves to the same wrong title again (why the author had to fix "96 Packs"
  // TWICE). Overwrite both with the corrected value.
  const corrected: BarcodeCacheValue = {
    found: true,
    source: hit.source,
    title: enriched,
    brand: web.brand ?? hit.brand ?? null,
    model: hit.model ?? null,
    description: hit.description ?? null,
    category: web.category ?? hit.category ?? null,
    image_url: hit.image_url ?? null,
    raw: stampFetchedAt({ corrected_from: thin }),
  };
  await writeTenantCache(ctx, corrected).catch(() => {});
  await platform()
    .sharedCache.put(BARCODE_NS, ctx.upc, corrected)
    .catch(() => {});

  // Supersede the thin BIdb/OFF entry for every future scan. Attribution
  // matters: the resolver only VERIFIES (instant-override) a correction that
  // carries an actor — an anonymous one parks in the review queue and never
  // fixes lookups (the `by=? verified=false` hole the golden e2e exposed).
  // The item's creator is the human whose correction this is.
  const creatorRow = await ctx.db
    .selectFrom("core_scan_inbox_items")
    .select(["created_by_user_id", "suggested_metadata"])
    .where("id", "=", ctx.itemId)
    .executeTakeFirst();
  const creator = creatorRow?.created_by_user_id ?? null;
  const unitLots = unitLotsOf(creatorRow?.suggested_metadata);
  void reportBarcodeCorrection({ upc: ctx.upc, field: "title", was: thin, now: enriched, userId: creator, lots: unitLots }).catch(
    () => {},
  );
  if (web.brand && web.brand !== hit.brand) {
    void reportBarcodeCorrection({
      upc: ctx.upc,
      field: "brand",
      was: hit.brand ?? null,
      now: web.brand,
      userId: creator,
      lots: unitLots,
    }).catch(() => {});
  }
}

/** Upsert the per-tenant barcode cache row for this UPC. Upsert (not
 *  insert-or-nothing) so mirroring a cross-tenant value or promoting a
 *  web-search resolution updates an existing row instead of being dropped. */
/** The fresh path's answer, to both caches. Takes the DURABLE outcome type:
 *  an unresolved one (throttled, refused, unreachable) cannot be passed here,
 *  which is what "do not cache it" looks like when it is a mechanism. */
async function cacheDurable(ctx: EnrichContext, durable: DurableBarcodeOutcome, hit: BarcodeHit | null): Promise<void> {
  const value: BarcodeCacheValue = {
    found: durable.outcome === "hit" && !!hit,
    source: hit?.source ?? "miss",
    title: hit?.title ?? null,
    brand: hit?.brand ?? null,
    model: hit?.model ?? null,
    description: hit?.description ?? null,
    category: hit?.category ?? null,
    image_url: hit?.image_url ?? null,
    raw: stampFetchedAt(withDecoded(hit?.raw, hit)),
  };
  await writeTenantCache(ctx, value).catch((err) =>
    console.error("[core-scan] tenant cache write failed:", (err as Error).message),
  );
  // A HIT is stable → no expiry; a MISS gets a TTL so a product later added
  // to the catalog is re-checked instead of being a permanent global "no".
  await platform()
    .sharedCache.put(BARCODE_NS, ctx.upc, value, value.found ? undefined : GLOBAL_MISS_TTL_SEC)
    .catch((err) => console.error("[core-scan] shared cache write failed:", (err as Error).message));
}

/** The cached stray keeps its own fetched-at clock; only the book check's is
 *  set, and only after a REACHED catalog said it holds no such book. */
async function stampBookChecked(ctx: EnrichContext, cached: BarcodeCacheValue): Promise<void> {
  const value: BarcodeCacheValue = { ...cached, raw: { ...(cached.raw ?? {}), __no_book_at: Date.now() } };
  await writeTenantCache(ctx, value);
  await platform().sharedCache.put(BARCODE_NS, ctx.upc, value);
}

async function writeTenantCache(ctx: EnrichContext, v: BarcodeCacheValue): Promise<void> {
  const fields = {
    found: v.found,
    source: v.source,
    title: v.title,
    brand: v.brand,
    model: v.model,
    description: v.description,
    category: v.category,
    image_url: v.image_url,
    raw: sql`${JSON.stringify(v.raw ?? {})}::jsonb` as never,
  };
  await ctx.db
    .insertInto("core_scan_barcode_cache")
    .values({ upc: ctx.upc, ...fields })
    .onConflict((c) => c.column("upc").doUpdateSet(fields))
    .execute();
}

/** Best-effort: pull an externally-sourced catalog/web-search image into
 *  core-files and stamp catalog_image_file_id on the inbox row. Network
 *  failures aren't fatal — the URL is already on the row for the UI to
 *  fetch directly. SSRF-guarded + size/time-bounded; uses the caller's
 *  bearer against our own API so the upload runs through normal auth. */
/** Download an external image into core-files and stamp it as the item's
 *  catalog image. Exported for the photo-options picker (set-as-catalog).
 *
 *  Once a cover is in the system it must STAY local: a committed record must
 *  never depend on re-fetching the source URL (which can 404/expire). A single
 *  transient hiccup here used to strand an item on a URL with no file, and the
 *  confirm then had nothing to attach — a workspace filed ~40 books and 3 came
 *  through coverless (2026-07-17). So we retry a few times; a still-URL-only item
 *  is later healed by the localize pass in /inbox/backfill-catalog-photos.
 *
 *  Returns true once a local file is stamped. */
/** A catalog provider that has no photo for a code often answers with a stock
 *  "no image" graphic instead of nothing at all. go-upc serves
 *  `https://go-upc.com/img/no-image-placeholder.png`, and we stored it, uploaded
 *  it and rendered it as the product's photo — over a real photo the user had
 *  already taken (reported 2026-07-20: a Buc-ee's mug showed a grey crossed-out
 *  camera).
 *
 *  Nothing is lost by refusing these: no image at all is honest and leaves the
 *  user's own photo standing, which is the whole "blank beats wrong" rule.
 *  Matched on the URL because every provider names them plainly; it costs
 *  nothing and happens before we spend a fetch. */
export function isPlaceholderImageUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  // Path + filename only: a legitimate product could sit on a host or query
  // string containing one of these words.
  let path: string;
  try {
    const u = new URL(url);
    path = `${u.pathname}`.toLowerCase();
  } catch {
    path = String(url).toLowerCase();
  }
  return /(^|[^a-z])(no[-_]?image|image[-_]?(un)?available|no[-_]?photo|placeholder|coming[-_]?soon|image[-_]?not[-_]?found|default[-_]?product)([^a-z]|$)/.test(
    path,
  );
}

/** The URL to STORE for a catalog image: the real one, or null for a stock
 *  "no image" graphic. Applied wherever a provider result becomes
 *  `catalog_image_url` so a placeholder never enters the row in the first
 *  place. */
export function catalogImageUrlOrNull(url: string | null | undefined): string | null {
  return url && !isUnusablePictureUrl(url) ? url : null;
}

/** Never a picture: a "no image" placeholder, or a stock agency's watermarked
 *  preview (stock-preview.ts, #3804). Every door a picture address comes in
 *  by asks here, and the fetch itself asks again on every redirect hop. */
export function isUnusablePictureUrl(url: string | null | undefined): boolean {
  return isPlaceholderImageUrl(url) || isStockPreviewUrl(url);
}

/** Every picture one catalog answer carries, its headline image first. */
export function listingImages(hit: { image_url?: string | null; raw?: Record<string, unknown> | null }): string[] {
  const raw = hit.raw && Array.isArray(hit.raw.images) ? (hit.raw.images as unknown[]) : [];
  const all = [hit.image_url, ...raw].filter((u): u is string => typeof u === "string" && u.length > 0);
  return [...new Set(all)].filter((u) => catalogImageUrlOrNull(u) && !isUnusablePictureUrl(u));
}

/** Store the first of the row's listing pictures that downloads and is not
 *  contradicted, trying the answer's own images in order, each once
 *  (`listing_images_tried`), before anything is searched for on the web.
 *  Returns whether one was stored. */
export async function downloadListingPicture(ctx: Pick<EnrichContext, "db" | "orgId" | "itemId">): Promise<boolean> {
  for (;;) {
    const row = await ctx.db
      .selectFrom("core_scan_inbox_items")
      .select(["suggested_name", "suggested_metadata"])
      .where("id", "=", ctx.itemId)
      .executeTakeFirst();
    if (!row) return false;
    const tried = new Set(((row.suggested_metadata as { listing_images_tried?: unknown } | null)?.listing_images_tried as string[] | undefined) ?? []);
    const next = listingImagesOf(row).find((u) => !tried.has(u));
    if (!next) return false;
    await ctx.db
      .updateTable("core_scan_inbox_items")
      .set({ suggested_metadata: sql`coalesce(suggested_metadata, '{}'::jsonb) || ${JSON.stringify({ listing_images_tried: [...tried, next] })}::jsonb` as never })
      .where("id", "=", ctx.itemId)
      .execute();
    if (await downloadCatalogImage(ctx, next).catch(() => false)) return true;
  }
}

/** The catalog picture address a writer may put on the row: never a stock
 *  placeholder, and never one whose own words (title, address) contradict
 *  what the row says it looks like (picture-agrees.ts). Every writer of a
 *  lookup's, a web result's or a vendor's picture asks here; the pixels are
 *  judged again when the picture is downloaded (#3729). */
async function agreeingCatalogUrl(
  ctx: Pick<EnrichContext, "db" | "itemId">,
  url: string | null | undefined,
  title: string | null | undefined,
): Promise<string | null> {
  const u = catalogImageUrlOrNull(url);
  if (!u) return null;
  const row = await ctx.db
    .selectFrom("core_scan_inbox_items")
    .select(["suggested_name", "suggested_candidates", "suggested_metadata"])
    .where("id", "=", ctx.itemId)
    .executeTakeFirst();
  const verdict = row ? pictureVerdict(looksOfRow(row), { title: title ?? null, url: u }) : null;
  if (verdict?.contradicts) {
    console.warn(`[core-scan] catalog picture ${u} for ${ctx.itemId} ${verdict.contradicts}; not used`);
    return null;
  }
  return u;
}

export async function downloadCatalogImage(
  ctx: Pick<EnrichContext, "db" | "orgId" | "itemId">,
  imageUrl: string,
  opts: {
    /** The rank pass saw several of the same unit in this photo and said which
     *  half holds one. Applied here because this is where the bytes land. */
    unitSide?: UnitSide | null;
    /** Take the picture only when it SHOWS a colour the row states (a blue
     *  skein, a blue picture). The ranking pass asks with this first and
     *  without it after, so a matching picture wins over the first that
     *  merely does not contradict (#3729). A refusal here stamps nothing. */
    mustShow?: boolean;
    /** The picture the order printed beside this very line (#5350): it IS
     *  the thing bought, so it is kept whole. No cut to one unit (a pack's
     *  photo of ten spools is the pack) and no colour test (a multicolour
     *  pack is every colour). Size, safety and the stock-preview refusal
     *  still apply. */
    asPrinted?: boolean;
  } = {},
): Promise<boolean> {
  // A stock "no image" graphic is not a photo, and an agency's preview is a
  // watermark. Refuse before spending a fetch.
  if (isUnusablePictureUrl(imageUrl)) return false;
  // The picture the person was SHOWN, through Cobblr's proxy: stored as it
  // was shown, and the site is not asked again (shown-images.ts, #4580). A
  // site that serves an image once and refuses the second ask was "That image
  // couldn't be used" on a picture the person was looking at full size.
  const kept = shownImage(ctx.orgId, imageUrl);
  if (!kept) {
    try {
      await assertSafeOutboundUrl(imageUrl);
    } catch {
      return false; // not a safe outbound target — never retry
    }
  }
  const MAX = 10 * 1024 * 1024;
  for (let attempt = 0; attempt < (kept ? 1 : 3); attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 500 * attempt));
    try {
      let raw: Uint8Array;
      let fetchedType: string;
      if (kept) {
        raw = kept.bytes;
        fetchedType = kept.mime;
      } else {
        const dlRes = await guardedImageFetch(imageUrl, {
          // Look like a BROWSER, not a bot: a real UA + a same-origin Referer +
          // an image Accept. Hotlink protection keys on exactly these — a missing
          // Referer / bot UA is why an image the user can SEE full-screen (their
          // browser sends them) 403s when WE fetch it (reported 2026-07-24).
          // guardedImageFetch re-validates each redirect hop.
          headers: browserImageHeaders(imageUrl),
          signal: AbortSignal.timeout(8_000),
        });
        if (!dlRes.ok) continue; // 5xx/timeout/blocked → try again
        if (Number(dlRes.headers.get("content-length") ?? 0) > MAX) return false; // too big — don't retry
        const blob = await dlRes.blob();
        if (blob.size === 0 || blob.size > MAX) return false;
        raw = new Uint8Array(await blob.arrayBuffer());
        fetchedType = blob.type;
      }
      const filename = imageUrl.split("/").pop()?.split("?")[0] || "catalog.jpg";
      // Store server-side via the platform files seam (in-process; generates
      // variants + the DB row), NOT the HTTP upload route — that route is the
      // USER upload surface and may be entitlement-gated (e.g. the trial tier
      // withholds user uploads). A fetched catalog image is not a user upload.
      // A clean studio shot is what the search was asked for, and what it often
      // returns is a small product adrift in a white field — correct, and
      // unreadable as a thumbnail. Trim the dead border so the product fills
      // its frame, keeping a margin so nothing is clipped. Returns null (and
      // the original is stored untouched) whenever trimming would not clearly
      // improve the picture.
      // Crop to ONE unit first when the ranker said the photo shows several,
      // THEN trim: the cut leaves the background the second unit was standing
      // on, and the trim is what takes it away.
      // The rank pass answers this when it runs, but it only runs on demand, so
      // the FIRST catalog image an item gets has no verdict. Fall back to the
      // ink-profile detector, which finds two separated objects of the same
      // width and colour wherever they sit in the frame.
      const single = opts.asPrinted
        ? raw
        : ((opts.unitSide ? await cropToUnit(raw, opts.unitSide) : await cropToFirstUnit(raw)) ?? raw);
      const trim = await trimCatalogMarginsWithVerdict(single);
      const trimmed = trim.bytes ?? single;
      // What colour the picture IS, from its pixels: a picture whose URL says
      // nothing (a bare image hash) is judged by what it shows. One that
      // contradicts every colour the row states is refused here, so the
      // caller tries the next candidate or the row keeps the person's photo;
      // the measurement rides on the row so a colour stated later is judged
      // against it too (picture-agrees.ts catalogPictureContradicts, #3729).
      const colour = await pictureColour(trimmed);
      const looksRow = await ctx.db
        .selectFrom("core_scan_inbox_items")
        .select(["suggested_name", "suggested_candidates", "suggested_metadata"])
        .where("id", "=", ctx.itemId)
        .executeTakeFirst();
      const stated = looksRow ? statedColoursOf(looksOfRow(looksRow, null, imageUrl)) : new Set<string>();
      if (opts.mustShow && !colourShows(stated, colour)) return false;
      // For a row identified from its own photo, the picture has to look like
      // that photo, not only share a colour word with it: a silver
      // flashlight's name search stored a yellow-handled lantern (#4037).
      const own = opts.asPrinted ? null : await ownPhotoColours(ctx.orgId, ctx.db as never, ctx.itemId).catch(() => null);
      const why = opts.asPrinted ? null : (colourContradiction(stated, colour) ?? (own ? looksDifferent(own, await pictureColours(trimmed)) : null));
      if (why) {
        console.warn(`[core-scan] catalog picture ${imageUrl} for ${ctx.itemId}: ${why}; not used`);
        // The writer that chose it may already have put its address on the
        // row; that address is the same picture and goes with it.
        await ctx.db
          .updateTable("core_scan_inbox_items")
          .set({
            catalog_image_url: null,
            suggested_metadata: sql`coalesce(suggested_metadata, '{}'::jsonb) || ${JSON.stringify({ catalog_image_withheld: { file_id: null, url: imageUrl, why, at: new Date().toISOString() } })}::jsonb`,
            updated_at: new Date(),
          })
          .where("id", "=", ctx.itemId)
          .where("catalog_image_url", "=", imageUrl)
          .where(CATALOG_PICTURE_NOT_PERSONS)
          .execute();
        return false;
      }
      const written = await platform().files.write(ctx.orgId, trimmed, {
        filename,
        mimeType: trimmed === raw ? fetchedType || "image/jpeg" : "image/jpeg",
        photoSource: { kind: "catalog", original_url: imageUrl, at: new Date().toISOString() },
      });
      if (!written) continue;
      await ctx.db
        .updateTable("core_scan_inbox_items")
        .set({
          catalog_image_file_id: written.fileId,
          // A stored picture ends the "busy"/"none" story. Left in place, the
          // throttled-pictures sweep kept re-asking six rows that already had
          // pictures every twenty minutes - and that steady trickle is exactly
          // what keeps a search engine's block in place (2026-09-06).
          // What the trim did rides on the row (catalog_image_trim), so a
          // picture that arrives untrimmed can be read, not reproduced (#3002).
          // Where it came from rides too (catalog_image_from): a stored file
          // keeps no address, and a picture whose source is later refused
          // must be findable (#3804).
          suggested_metadata: sql`(coalesce(suggested_metadata, '{}'::jsonb) - 'catalog_image_status' - 'catalog_colour') || ${JSON.stringify({ catalog_image_trim: trim.verdict, catalog_image_from: imageUrl, ...(colour ? { catalog_colour: { ...colour, file_id: written.fileId } } : {}) })}::jsonb`,
          updated_at: new Date(),
        })
        .where("id", "=", ctx.itemId)
        // Never over a picture the person picked while this download was
        // out (metadata.ts CATALOG_PICTURE_NOT_PERSONS).
        .where(CATALOG_PICTURE_NOT_PERSONS)
        .execute();
      return true;
    } catch (err) {
      if (err instanceof StockPreviewRefused) return false;
      console.error(
        `[core-scan] catalog image download attempt ${attempt + 1} failed:`,
        (err as Error).message,
      );
    }
  }
  return false;
}
