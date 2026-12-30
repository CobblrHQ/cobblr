// VOCAB-ENUMERATION OK: each role named here has its own consequence for a
// match, and that is the point of a role: expiry decides "expired", pack the
// count, identifier a match tier as exact as a barcode. A new role changes
// nothing here until it means something to matching.
// "Already tracked" — find entities the workspace ALREADY has that match a
// scan, by exact barcode or by name-token overlap. The heads-up banner +
// the lookup half of attach-to-existing (see scan-parity-final-mile.md).
//
// Barcode tier: every confirm stamps `metadata.barcode` on the entity it
// creates, and entity list-resolvers fall back to `metadata->>'<key>'` for
// unknown filter keys (inventory's D8 dialect). So `filter: { barcode }` IS
// the barcode index — no new framework. One trap: the contract says a
// resolver may IGNORE unknown filter keys (returning unfiltered rows), so
// every hit is post-verified against fields.metadata.barcode before it can
// claim "already tracked". A kind that doesn't expose metadata simply can't
// match by barcode — safe, never a false positive.
//
// Name tier: `q` free-text per scannable kind, then ranked by shared
// significant tokens (≥2, the same bar the combine clusters use) so "WD-40
// EZ-Reach" matches "WD-40 EZ-Reach Lubricant" but not "WD External Drive".

import { GENERIC_NOUNS } from "@cobblr/platform-contract/table-fit";
import type { Kysely } from "kysely";
import { identifierFieldNames, platform, type EntityListQuery, type EntityViewer, type ResolvedEntity, type ScannableKind, SYSTEM_VIEWER } from "@cobblr/platform-contract";
import { scanTargetsForOrg } from "./scan-target.js";
import { isJunkName } from "./enrich.js";
import { identifierEquals, identifierForms } from "./identifier-equals.js";
import { sameProduct, versionsAgree } from "@cobblr/platform-contract/same-product";
import { HOLDING_OF } from "@cobblr/platform-contract/holdings";

export interface TrackedMatch {
  kind: string;
  id: string;
  title: string;
  subtitle: string | null;
  image_path: string | null;
  detail_url: string | null;
  /** Instance slug parsed from the detail route (`/instances/<x>/items/…`) —
   *  the attach endpoint needs it to hit the instance-scoped CRUD path. */
  instance: string | null;
  noun: string;
  qty: number | null;
  /** The unit its count is kept in ("g", "each"), when the record says. A
   *  count of spools is not grams (#5905). */
  unit?: string | null;
  /** The unit measures (grams, metres, litres) rather than counts, as the
   *  workspace's units vocabulary resolves it: a count of things is never
   *  added to it (#5905). Unknown or unresolved units count. */
  measured?: boolean;
  /** Where it lives now — shown on the banner ("· 📍Garage Shelf") and used
   *  by move-mode to skip entities already in the active bin. */
  location_id: string | null;
  /** The stock already on the shelf is past the date carried by this kind's
   *  `expiry`-role field. Resolved from the ROLE, never a field name, so "best
   *  before" / "use by" / "service due" all work. The cadence ledger cannot
   *  derive this — it keeps events, not the record's dates — so a re-purchase
   *  of something that had already gone off would otherwise be recorded as
   *  consumption, raising the learned rate for food that got binned. */
  expired: boolean;
  /** `identifier`: the scanned code equalled an identifier-ROLE field on the
   *  record (a book's ISBN, a declared serial). As exact as a barcode match,
   *  and reported in barcode_matches for the same reason. */
  matched_by: "barcode" | "name" | "bin" | "identifier";
  /** For an identifier match, the field's label ("ISBN"), so the banner can say
   *  "same ISBN" rather than "same barcode". */
  matched_label?: string | null;
  /** The thing this record is a place of: one item kept in several places is
   *  one card with a record per place (`holding-of`), and every place carries
   *  the item's barcode. Its own id for a record kept in one place. Matches
   *  sharing it are ONE thing, never "any of N things". */
  card_id?: string;
}

/** A named field's value, flat or nested under `metadata` — native columns land
 *  flat, bundle-added ones do not, and a caller naming a field should not have
 *  to know which. */
function fieldValue(fields: Record<string, unknown>, name: string): unknown {
  if (fields[name] !== undefined) return fields[name];
  const meta = fields.metadata;
  return meta && typeof meta === "object" ? (meta as Record<string, unknown>)[name] : undefined;
}

function isExpired(fields: Record<string, unknown>, expiryField: string | null | undefined): boolean {
  if (!expiryField) return false;
  const v = fieldValue(fields, expiryField);
  if (typeof v !== "string" || !v) return false;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return false;
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  return t < midnight.getTime();
}

/** kind → the name of its `expiry`-role field, for this org. Custom-field defs
 *  are a PLATFORM table in cobblr_meta, so this needs no tenant pool and no
 *  bearer: one small read per findTracked call. */
async function expiryFieldsByKind(orgId: string): Promise<Map<string, string>> {
  try {
    const meta = platform().db.meta as unknown as Kysely<{
      module_field_defs: { org_id: string; entity_kind: string; name: string; field_role: string | null };
    }>;
    const rows = await meta
      .selectFrom("module_field_defs")
      .select(["entity_kind", "name"])
      .where("org_id", "=", orgId)
      .where("field_role", "=", "expiry")
      .execute();
    return new Map(rows.map((r: { entity_kind: string; name: string }) => [r.entity_kind, r.name]));
  } catch {
    return new Map(); // no defs, no opinion — never fail a scan over this
  }
}

const STOP = new Set([
  "the", "and", "for", "with", "from", "pack", "pcs", "pieces", "count",
  "set", "kit", "new", "oem", "genuine", "original", "assorted",
]);

export function tokens(s: string | null | undefined): string[] {
  return (s ?? "")
    .toLowerCase()
    .match(/[a-z0-9]{3,}/g)
    ?.filter((t) => !STOP.has(t)) ?? [];
}

/** The significant tokens the name tier PROBES the list resolver with. The
 *  resolver's `q` is a full-PHRASE substring LIKE, so probing with the whole
 *  scan name ("Honda Civic Hatchback") only returns rows that CONTAIN it and
 *  starves the ranking below. Probing token-by-token ("honda", "civic", …) and
 *  unioning is what lets a stored "2019 Honda Civic" surface. Capped at the 3
 *  longest so each kind is a few cheap lookups. Exported for the guardrail test. */
export function probeTokens(name: string): string[] {
  return [...new Set(tokens(name))].sort((a, b) => b.length - a.length).slice(0, 3);
}

// Known limit of probing a substring LIKE: a TRUNCATED abbreviation is still a
// substring of its full word ("mozz" ⊂ "mozzarella"), so the row comes back and
// the ranking below reunites them. A VOWEL-DROPPED one is not ("shrd" ⊄
// "shredded"), so it only surfaces when another token on the same line fetches
// the row — "SHRD MOZZ" works, "CHKN BRST" does not. Finding a row by a
// skeleton alone needs a different index (trigram / a normalized column), not a
// looser ranking.

/** Shortest abbreviation we'll believe. Three letters matches far too much
 *  ("red" would abbreviate "reduced"), and the cost of being wrong is offering
 *  a merge into the wrong entity. */
const MIN_ABBREV = 4;
/** How much longer the full word may be than its abbreviation. Without a cap,
 *  "cat" abbreviates "concatenation". */
const MAX_STRETCH = 3;

/** Does `abbr` look like `full` shortened the way a receipt shortens it?
 *
 *  A till printer has ~40 characters per line, so it drops vowels ("SHRD" for
 *  shredded) or cuts the tail ("MOZZ" for mozzarella) — and which one it did is
 *  not knowable, so this tests the shape both share: every letter of the short
 *  form appears in the long one, in order, from the same first letter. Purely
 *  structural, no dictionary of grocery words: the same rule that reunites
 *  "SHRD MOZZ" with "Shredded Mozzarella" reunites "GALV WSHR" with
 *  "Galvanized Washer" without knowing what either is. */
export function looksAbbreviated(abbr: string, full: string): boolean {
  if (abbr.length < MIN_ABBREV) return false;
  if (full.length <= abbr.length) return false;
  if (full.length > abbr.length * MAX_STRETCH) return false;
  if (abbr[0] !== full[0]) return false;
  let i = 0;
  for (const ch of full) {
    if (ch === abbr[i]) i += 1;
    if (i === abbr.length) return true;
  }
  return false;
}

/** One scan token against one stored token: equal, or either is the other's
 *  abbreviation (the part may have been created from the receipt first, in
 *  which case the ABBREVIATED name is the stored one). */
function tokenMatches(want: string, have: string): boolean {
  return want === have || looksAbbreviated(want, have) || looksAbbreviated(have, want);
}

/** The name-tier match decision + strength for a (scan tokens, stored title)
 *  pair: ≥2 shared significant tokens covering most of the shorter name (or the
 *  single word when the scan is one word). Exported so the rule — the Honda-Civic
 *  class the phrase-LIKE probe silently broke — is unit-tested directly.
 *
 *  A token counts as shared when it's equal OR an abbreviation of a stored one,
 *  so a receipt line ("SHRD MOZZ 8Z") finds the part a fuller name created —
 *  the case that otherwise made every weekly repeat purchase a NEW part and
 *  quietly split its own price history in half. Each stored token is spent at
 *  most once, so a two-word scan can't score 2 against a single stored word. */
export function nameOverlap(
  want: string[],
  storedTitle: string,
  /** What the two sides are known to share by declaration rather than by
   *  identity: the maker and the kind of thing. "Royal Doulton" and
   *  "Character Jug" are four of the five words on a Geronimo and on a Don
   *  Quixote, and they say what the things are, never which one (#3065).
   *  Taken out of both sides before the count, so the words that remain are
   *  the ones that name the thing. */
  ignore: { brand?: string | null; category?: string | null } = {},
): { shared: number; pass: boolean } {
  // "Character Jugs" names the kind of a "Character Jug": compared as stems.
  const stem = (w: string): string => w.replace(/(ie)?s$/, (m) => (m === "ies" ? "y" : ""));
  const known = new Set([...tokens(ignore.brand ?? ""), ...tokens(ignore.category ?? "")].map(stem));
  const wanted = want.filter((w) => !known.has(stem(w)));
  const stored = tokens(storedTitle);
  const have = stored.filter((h) => !known.has(stem(h)));
  // The lower bar is earned by the SCAN's name: its maker and kind set aside,
  // the words left are the ones that name the thing. A record that lost its
  // own category word ("Domain") earns nothing: the scan still names itself
  // with all its words, and one generic word left in common is not a name
  // ("Review 10mm socket" is not "Review EUR domain", #5813).
  const stripped = wanted.length < want.length;
  // A scan that is nothing but the maker and the kind cannot name a record.
  if (wanted.length === 0) return { shared: 0, pass: false };
  const spent = new Set<number>();
  let shared = 0;
  for (const w of wanted) {
    const hit = have.findIndex((h, i) => !spent.has(i) && tokenMatches(w, h));
    if (hit >= 0) {
      spent.add(hit);
      shared += 1;
    }
  }
  const ratio = shared / Math.max(1, Math.min(wanted.length, new Set(have).size));
  // With the maker and the kind gone, the words left are the ones that name
  // the thing, and one of them shared over half of the shorter side is a
  // name ("Civic Hatchback" and "2019 Civic" are one car); with nothing
  // known to strip, the bar stays two shared words, as before.
  const pass = wanted.length === 1 ? shared === 1 : stripped ? shared >= 1 && ratio >= 0.5 : shared >= 2 && ratio >= 0.6;
  return { shared, pass };
}

/** The words a scan and a record share by declaration: the maker and the
 *  kind, from the scan's brand and category and the record's own fields. */
export function knownWords(
  opts: { brand?: string | null; seller?: string | null; category?: string | null; fields?: Record<string, unknown> | null },
  stored: Record<string, unknown>,
  storedTitle = "",
): { brand: string | null; category: string | null } {
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  const recordMaker = [stored.manufacturer, stored.brand, stored.maker].map(text).filter(Boolean).join(" ");
  // The scan's maker is shared only when the record names it too. Set aside
  // against a record that never names it, it left a Coca-Cola can with the
  // one word "can", and that was the WD-40 can on the shelf (#8876).
  const recordWords = new Set(tokens(`${storedTitle} ${recordMaker}`));
  const scanMaker = tokens(text(opts.brand)).some((w) => recordWords.has(w)) ? text(opts.brand) : "";
  // Who sold it says nothing about what it is: every line of one receipt
  // carries the shop's words, and a shop's name in two records' titles makes
  // them neighbours, never one thing (#5813).
  const brand = [scanMaker, opts.seller, recordMaker].map(text).filter(Boolean).join(" ");
  const category = [opts.category, opts.fields?.category, stored.category, stored.category_name, stored.kind, stored.type]
    .map(text)
    .filter(Boolean)
    .join(" ");
  return { brand: brand || null, category: category || null };
}

function metaBarcode(fields: Record<string, unknown>): string | null {
  const md = fields.metadata as Record<string, unknown> | null | undefined;
  const b = md && typeof md.barcode === "string" ? md.barcode.trim() : "";
  return b || null;
}

function toMatch(
  e: { kind: string; id: string; title: string; subtitle?: string; image_path?: string; detailUrl?: string; fields: Record<string, unknown> },
  info: { noun: string; qtyField?: string },
  matchedBy: "barcode" | "name" | "bin" | "identifier",
  expiryField?: string | null,
): TrackedMatch {
  const rawQty = info.qtyField ? e.fields[info.qtyField] : undefined;
  const qty = typeof rawQty === "number" ? rawQty : Number(rawQty);
  // The instance slug: from the detail route when the resolver supplies one,
  // else the row's own `instance` column (assets/inventory instance rows carry
  // it) — the attach/merge endpoint needs it to hit the instance-scoped path,
  // and a plain module PATCH would 404 or target the wrong instance.
  const inst =
    e.detailUrl?.match(/^\/instances\/([^/]+)\/items\//)?.[1] ??
    (typeof e.fields.instance === "string" && e.fields.instance ? e.fields.instance : null);
  return {
    kind: e.kind,
    id: e.id,
    title: e.title,
    subtitle: e.subtitle ?? null,
    image_path: e.image_path ?? null,
    detail_url: e.detailUrl ?? null,
    instance: inst,
    noun: info.noun,
    qty: Number.isFinite(qty) ? qty : null,
    unit: typeof e.fields.unit === "string" && e.fields.unit.trim() ? e.fields.unit.trim() : null,
    location_id: typeof e.fields.location_id === "string" ? e.fields.location_id : null,
    expired: isExpired(e.fields, expiryField),
    matched_by: matchedBy,
  };
}

/**
 * Every kind THIS workspace has, instances included, with the module details
 * a match needs.
 *
 * Not listScannable(). That is the process-global registry of BASE kinds, and a
 * record living in a named instance does not appear in its base kind's list.
 * Groceries, Tea and Spices are instances, so on a grocery receipt this walked
 * every kind except the one the food was in: tracked_match was never stamped,
 * the card never refused Add, File all never merged, and one product became
 * two rows a week apart (2026-09-06, measured: 14 pending rows, every
 * tracked_match null, /tracked-matches returning nothing).
 *
 * The merge details still come from the owning MODULE, because an instance is
 * a skin over it.
 */
interface OrgKind {
  kind: string;
  noun: string;
  /** The named instance it lives in; null for the module's own table, the
   *  catch-all that holds anything. */
  instance?: string | null;
  qtyField?: string;
  /** The kind's NATIVE identifier fields (a part's serial_number), by role,
   *  with the words a person reads for each ("VIN" on a vehicle). */
  nativeIdentifiers: Array<{ name: string; label: string }>;
}

/** What a person calls a native field: the label the kind (or the workspace's
 *  instance) gives it, else its name in words. Never the column name: a match
 *  card read "same serial_number" over a car whose field says VIN (#4523). */
function nativeLabel(record: { fields?: Array<{ name: string; label?: string | null }> }, name: string): string {
  const f = (record.fields ?? []).find((x) => x.name === name);
  return f?.label?.trim() || name.replace(/_/g, " ");
}

async function kindsForOrg(orgId: string): Promise<OrgKind[]> {
  const kinds: ScannableKind[] = await scanTargetsForOrg(orgId);
  return kinds.map((k) => ({
    kind: k.kind,
    noun: k.noun,
    instance: k.instance ?? null,
    ...(k.qtyField ? { qtyField: k.qtyField } : {}),
    nativeIdentifiers: identifierFieldNames(k.record).map((name) => ({ name, label: nativeLabel(k.record, name) })),
  }));
}

/** The workspace's identifier-ROLE custom fields, per kind: a bundle's ISBN, a
 *  declared serial. Read by role (field_role identifier, or a decode_role of
 *  identifier:<decoder>), never by name. The seeded Hobbit's ISBN lived in a
 *  custom field neither "you already have" nor the duplicate finder could
 *  see, so an ISBN scan made a second, blank Hobbit (2026-09-12). */
export async function identifierFieldsByKind(
  orgId: string,
): Promise<Map<string, Array<{ name: string; label: string }>>> {
  const out = new Map<string, Array<{ name: string; label: string }>>();
  try {
    const meta = platform().db.meta as unknown as Kysely<{
      module_field_defs: {
        org_id: string;
        entity_kind: string;
        name: string;
        display_label: string | null;
        field_role: string | null;
        decode_role: string | null;
      };
    }>;
    const rows = await meta
      .selectFrom("module_field_defs")
      .select(["entity_kind", "name", "display_label"])
      .where("org_id", "=", orgId)
      .where((eb) => eb.or([eb("field_role", "=", "identifier"), eb("decode_role", "like", "identifier:%")]))
      .execute();
    for (const r of rows) {
      const list = out.get(r.entity_kind) ?? [];
      list.push({ name: r.name, label: r.display_label || r.name });
      out.set(r.entity_kind, list);
    }
  } catch {
    // no defs, no opinion; never fail a scan over this
  }
  return out;
}

const FAMILY_NOISE = new Set(["type", "kind", "part", "stock", "general", "misc", "other", "my", "the", "of", "and"]);
const familyStem = (w: string): string => w.replace(/(ie)?s$/, (m) => (m === "ies" ? "y" : ""));
function familyWords(...parts: Array<string | null | undefined>): Set<string> {
  const out = new Set<string>();
  for (const p of parts)
    for (const w of (p ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
      const s = familyStem(w);
      if (s.length > 1 && !FAMILY_NOISE.has(s) && !GENERIC_NOUNS.has(s)) out.add(s);
    }
  return out;
}

/** Whether a table holds the same kind of thing as one the scan is routed
 *  to: the same kind, or a table whose own words (its instance, its noun)
 *  share one with the routed table's. "Filament Types" holds what "Filament"
 *  holds; Groceries and 3D Printers do not (#6004). */
export function sameFamily(
  k: { kind: string; noun?: string | null; instance?: string | null },
  tables: ReadonlyArray<{ kind: string | null; instance: string | null; label: string | null }>,
): boolean {
  // A module's own table is its catch-all: it holds anything, so its table
  // rules nothing out and the name decides (a spool kept in Inventory).
  if (k.instance === null) return true;
  const mine = familyWords(k.kind.split(":")[0], k.noun);
  return tables.some((t) => {
    if (t.kind && t.kind === k.kind) return true;
    const theirs = familyWords(t.kind?.split(":")[0], t.instance, t.label);
    for (const w of theirs) if (mine.has(w)) return true;
    return false;
  });
}

async function checkedTrackedList(orgId: string, kind: string, query: EntityListQuery, viewer?: EntityViewer) {
  const result = await platform().entities.list(orgId, kind, query, viewer);
  if (result.failed || result.unlisted) throw new Error(`Could not check existing records in ${kind}`);
  return result;
}

export async function findTracked(
  orgId: string,
  opts: {
    barcode?: string | null;
    name?: string | null;
    /** The scan's own identity fields (its top candidate's, as routed or
     *  inherited): a set number, a model, an ISBN. A record whose identifier
     *  differs is never a name match, however the words overlap. */
    fields?: Record<string, unknown> | null;
    /** The maker the scan names, and the kind of thing its route calls it
     *  (the candidate's category): what two records share by declaration,
     *  never evidence they are one record (#3065). */
    brand?: string | null;
    /** The shop the row was bought from (its receipt's seller): set aside
     *  like the maker, never evidence of identity (#5813). */
    seller?: string | null;
    category?: string | null;
    /** A model or part number a person gave for the scan ("S-12415"). As
     *  exact as a barcode: a record whose part number, or identifier-role
     *  field, is this one is the same thing, wherever it is kept. */
    identifier?: string | null;
    /** The tables the scan is routed to. A name is only matched among
     *  records of the same kind of thing (sameFamily); a code or a part
     *  number is identity and is matched anywhere. */
    tables?: ReadonlyArray<{ kind: string | null; instance: string | null; label: string | null }> | null;
  },
): Promise<{ barcode_matches: TrackedMatch[]; name_matches: TrackedMatch[] }> {
  const barcode = opts.barcode?.trim() || null;
  const partNumber = opts.identifier?.trim() || null;
  const [kinds, expiryByKind, identifierByKind] = await Promise.all([
    kindsForOrg(orgId),
    expiryFieldsByKind(orgId),
    barcode || partNumber ? identifierFieldsByKind(orgId) : new Map<string, Array<{ name: string; label: string }>>(),
  ]);
  const name = opts.name && !isJunkName(opts.name) ? opts.name.trim() : null;

  const barcodeMatches: TrackedMatch[] = [];
  if (barcode) {
    const perKind = await Promise.all(
      kinds.map(async (k) => {
        // Every spelling of the code: a record stamped from the skein's
        // UPC-A is the product its bulk sticker's GTIN-14 names (#3729).
        const found = new Map<string, ResolvedEntity>();
        for (const form of identifierForms(barcode)) {
          // SYSTEM-READ: the post-verify below reads the code from the row;
          // a hidden identifier must still match, or the scan files a duplicate.
          const res = await checkedTrackedList(orgId, k.kind, { filter: { barcode: form }, limit: 3 }, SYSTEM_VIEWER);
          for (const e of res.items) found.set(`${e.kind}:${e.id}`, e);
        }
        // Post-verify: only rows whose metadata REALLY carries this code, in
        // any spelling, count (a resolver that ignored the filter returns
        // arbitrary rows).
        const byBarcode = [...found.values()]
          .filter((e) => identifierEquals(metaBarcode(e.fields), barcode))
          .map((e) => toMatch(e, k, "barcode", expiryByKind.get(e.kind)));
        // Identifier tier: the code equals an identifier-ROLE field on the
        // record (a book's ISBN, a declared serial). Probed by each form the
        // code can take (an ISBN-10 and its ISBN-13 are one book) and
        // post-verified the same way, since a resolver may ignore the filter.
        const idFields = [
          ...(identifierByKind.get(k.kind) ?? []),
          ...k.nativeIdentifiers,
        ];
        const seen = new Set(byBarcode.map((m) => `${m.kind}:${m.id}`));
        const byIdentifier: TrackedMatch[] = [];
        for (const f of idFields) {
          for (const form of identifierForms(barcode)) {
            // SYSTEM-READ: verifies the identifier on the row, hidden or not.
            const r = await checkedTrackedList(orgId, k.kind, { filter: { [f.name]: form }, limit: 3 }, SYSTEM_VIEWER);
            for (const e of r.items) {
              const key = `${e.kind}:${e.id}`;
              if (seen.has(key) || !identifierEquals(fieldValue(e.fields, f.name), barcode)) continue;
              seen.add(key);
              byIdentifier.push({ ...toMatch(e, k, "identifier", expiryByKind.get(e.kind)), matched_label: f.label });
            }
          }
        }
        return [...byBarcode, ...byIdentifier];

      }),
    );
    barcodeMatches.push(...perKind.flat());
  }

  // Part-number tier. Every filing stamps the scan's part number on the record
  // (`metadata.sku`) the way it stamps the barcode, so the same probe-and-verify
  // finds it; an identifier-role field carrying it counts too. Eight bins
  // scanned in the kitchen and four in the garage are one thing in two places
  // (core#4552), and a name ("Storage Bin") cannot tell them from any other bin.
  if (partNumber && !(barcode && identifierEquals(barcode, partNumber))) {
    const seen = new Set(barcodeMatches.map((m) => `${m.kind}:${m.id}`));
    const spellings = [...new Set([partNumber, partNumber.toUpperCase(), partNumber.toLowerCase()])];
    const perKind = await Promise.all(
      kinds.map(async (k) => {
        const out: TrackedMatch[] = [];
        const probe = async (field: string, label: string, read: (e: ResolvedEntity) => unknown) => {
          for (const form of spellings) {
            // SYSTEM-READ: verifies the part number on the row, hidden or not.
            const r = await checkedTrackedList(orgId, k.kind, { filter: { [field]: form }, limit: 5 }, SYSTEM_VIEWER);
            for (const e of r.items) {
              const key = `${e.kind}:${e.id}`;
              if (seen.has(key) || !identifierEquals(read(e), partNumber)) continue;
              seen.add(key);
              out.push({ ...toMatch(e, k, "identifier", expiryByKind.get(e.kind)), matched_label: label });
            }
          }
        };
        await probe("sku", "part number", (e) => (e.fields.metadata as Record<string, unknown> | null | undefined)?.sku);
        for (const f of [...(identifierByKind.get(k.kind) ?? []), ...k.nativeIdentifiers]) {
          await probe(f.name, f.label, (e) => fieldValue(e.fields, f.name));
        }

        return out;
      }),
    );
    barcodeMatches.push(...perKind.flat());
  }

  const nameMatches: TrackedMatch[] = [];
  if (name) {
    const want = tokens(name);
    if (want.length) {
      const seen = new Set(barcodeMatches.map((m) => `${m.kind}:${m.id}`));
      // Probe token-by-token (see probeTokens) and union — one `q: name` phrase
      // probe would starve the ranking. The shared-token ratio (nameOverlap)
      // then decides, so "Prusa PLA Filament Black" won't match "Prusa Nozzle Kit".
      const probes = probeTokens(name);
      // Before any word is scored: only records of the same kind of thing
      // as the scan. One shared word made a filament spool "the Apricot
      // Jasmine Tea you have" (#6004). A row routed only to a catch-all says
      // nothing of its kind, so it is matched everywhere (routedTablesOf).
      const nameKinds = opts.tables?.length ? kinds.filter((k) => sameFamily(k, opts.tables!)) : kinds;
      const perKind = await Promise.all(
        nameKinds.map(async (k) => {
          const byId = new Map<string, ResolvedEntity>();
          const pages = await Promise.all(
            probes.map((t) =>
              checkedTrackedList(orgId, k.kind, { q: t, limit: 8 }),
            ),
          );
          for (const page of pages)
            for (const e of page.items) byId.set(`${e.kind}:${e.id}`, e);
          return [...byId.values()]
            .filter((e) => !seen.has(`${e.kind}:${e.id}`))
            // An entity that already carries a DIFFERENT barcode is a
            // different SKU — never offer it as a fuzzy match
            // (stops link-barcode from clobbering the wrong entity's code).
            .filter((e) => {
              const b = metaBarcode(e.fields);
              return !b || !barcode || b === barcode;
            })
            // The maker and the kind on EITHER side are taken out of the
            // count: the scan's brand and category, and the record's own
            // manufacturer and category fields.
            .map((e) => ({ e, ...nameOverlap(want, e.title, knownWords(opts, e.fields, e.title)) }))
            .filter(({ pass }) => pass)
            // The identity the two sides already carry outranks the word
            // overlap that got them here: a record with a different set
            // number, model or ISBN, or a different model number in its
            // name, is a different product (same-product.ts, one rule
            // with the inbox's Combine offer). Two LEGO sets were offered
            // as one by their shared "building set" (#2977).
            .filter(({ e }) => sameProduct({ name, fields: { ...(opts.fields ?? {}), ...(opts.brand ? { manufacturer: opts.brand } : {}) } }, { name: e.title, fields: e.fields }).verdict !== "different")
            // The same version on both sides is the strongest name evidence
            // there is: it ranks above a match that only shares words.
            .map(({ e, shared }) => ({ m: toMatch(e, k, "name", expiryByKind.get(e.kind)), shared: shared + (versionsAgree(name, e.title) ? 2 : 0) }));

        }),
      );
      // The three best THINGS, with every place of each: three places of one
      // item must not crowd out a second item that also matched.
      const ranked = perKind.flat().sort((a, b) => b.shared - a.shared);
      await withCards(orgId, ranked.map(({ m }) => m));
      const keep = new Set<string>();
      for (const { m } of ranked) {
        if (keep.size >= 3 && !keep.has(m.card_id ?? m.id)) continue;
        keep.add(m.card_id ?? m.id);
        nameMatches.push(m);
      }
    }
  }

  await withCards(orgId, barcodeMatches);
  await withMeasures(orgId, [...barcodeMatches, ...nameMatches]);
  return { barcode_matches: barcodeMatches, name_matches: nameMatches };
}

/** Mark each match whose unit measures rather than counts, through the
 *  workspace's units vocabulary (core-units owns it). A unit it cannot
 *  resolve, or a vocabulary that cannot be asked, is a count: the hold this
 *  feeds only ever holds back an add, never makes one. */
async function withMeasures(orgId: string, matches: TrackedMatch[]): Promise<void> {
  const units = [...new Set(matches.map((m) => m.unit).filter((u): u is string => !!u))];
  if (!units.length) return;
  const measured = new Map<string, boolean>();
  for (const u of units) {
    let info: { category: string } | null = null;
    try {
      info = await platform().units.resolve(orgId, u);
    } catch {
      // pass-catch: an unresolved unit counts; the hold only ever holds back an add
      info = null;
    }
    measured.set(u, !!info && info.category !== "count");
  }
  for (const m of matches) if (m.unit) m.measured = measured.get(m.unit) ?? false;
}

/** Stamp each match with the card it belongs to (itself when it is kept in
 *  one place), one pairing read per kind. A lookup that fails THROWS: read
 *  as "each its own card", two places of one thing became two things, and
 *  a pick of one of them was refused as not one of its places (#4985). */
export async function withCards(orgId: string, matches: TrackedMatch[]): Promise<void> {
  const byKind = new Map<string, TrackedMatch[]>();
  for (const m of matches) if (!m.card_id) byKind.set(m.kind, [...(byKind.get(m.kind) ?? []), m]);
  for (const [kind, ms] of byKind) {
    const pairs = await platform().pairings.findBySources({ orgId, sourceKind: kind, sourceIds: ms.map((m) => m.id), targetKind: kind, relationshipKind: HOLDING_OF });
    const cardOf = new Map(pairs.map((p) => [p.sourceId, p.targetId]));
    for (const m of ms) m.card_id = cardOf.get(m.id) ?? m.id;
  }
}

/** Every place one card is kept in: the card itself and its holdings, each
 *  with where it is and how many are there. */
export async function placesOfCard(orgId: string, kind: string, cardId: string): Promise<Array<{ id: string; location_id: string | null; qty: number | null; title: string }>> {
  // A failed read throws: "no other places" would let a scan add to a place
  // nobody chose (#4985).
  const held = await platform().pairings.findByTargets({ orgId, sourceKind: kind, targetKind: kind, targetIds: [cardId], relationshipKind: HOLDING_OF });
  const refs = [cardId, ...held.map((h) => h.sourceId)].map((id) => ({ kind, id }));
  const resolved = await platform().entities.lookupMany(orgId, refs);
  return resolved.map((e) => ({
    id: e.id,
    title: e.title,
    location_id: typeof e.fields.location_id === "string" ? e.fields.location_id : null,
    qty: typeof e.fields.qty === "number" ? e.fields.qty : e.fields.qty != null && Number.isFinite(Number(e.fields.qty)) ? Number(e.fields.qty) : null,
  }));
}

/** Everything that LIVES in one bin (location), across the scannable kinds.
 *  The single-SKU-bin shortcut (scan the bin's QR → adjust that item's count
 *  directly): `single` is true when EXACTLY one item calls this bin home — its
 *  qty IS the bin count (Cobblr multi-location = one row per location, so the
 *  count is bin-scoped by construction). Derived, never declared: drop a second
 *  SKU in the bin and the shortcut stops firing on its own. Same defensive
 *  post-verify as the barcode tier — a resolver that ignores the location_id
 *  filter can't fake a single-SKU bin. */
export async function findBinContents(
  orgId: string,
  locationId: string,
): Promise<{ items: TrackedMatch[]; single: boolean }> {
  const kinds = await kindsForOrg(orgId);
  const expiryByKind = await expiryFieldsByKind(orgId);
  const perKind = await Promise.all(
    kinds.map(async (k) => {
      try {
        const res = await platform().entities.list(orgId, k.kind, {
          filter: { location_id: locationId },
          limit: 6,
        });
        return res.items
          .filter((e) => typeof e.fields.location_id === "string" && e.fields.location_id === locationId)
          .map((e) => toMatch(e, k, "bin", expiryByKind.get(e.kind)));
      } catch {
        return [];
      }
    }),
  );
  const items = perKind.flat();
  return { items, single: items.length === 1 };
}
