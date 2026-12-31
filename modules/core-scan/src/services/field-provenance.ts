// What a model's fields may say about a thing, given what was actually seen.
//
// A photo of four balls of yarn was split into four children; each child's
// own routing turn, looking at the same picture, filled Vendor "Amazon" and
// "Local yarn shop", and gave the two balls named Signature 4 Ply two
// different weights, 3 DK and 4 Aran, beside an Add button (#2970). Nothing
// in the picture says where it was bought, and one picture cannot say two
// weights for one product: those values were invented, and the router's
// note beside them read as the record of a fact.
//
// Two rules, applied where the model's fields are adopted, after it answers
// and before anything is stored (the seam the receipt facts and the split
// inheritance already use):
//
//   1. Field provenance. Where, when and for how much a thing was BOUGHT
//      (the purchase fields named in the platform contract) comes only from
//      purchase evidence: a receipt or order session, or a person's own
//      words on the capture. A photo identify, a split, a barcode or web
//      lookup has none, and a purchase field on their candidates is
//      stripped. The router's note stays; identity fields (weight, colour,
//      fibre, size) may come from a photo.
//
//   2. Siblings agree or nobody does. Children of one split that share a
//      name are one product seen in one picture; when the model gives them
//      different values for an identity field, at least one is invented
//      and there is no telling which, so the field is blank on all of them
//      and the row says why. Never a coin flip.

import { isPurchaseField } from "@cobblr/platform-contract/receipt-fact-names";
import {
  acquisitionSourceConflict,
  fieldProvenanceOf,
  isAcquiredFromField,
  isSellerField,
  purchaseEvidenceOf,
  purchaseFieldRole,
  type FieldProvenanceMap,
} from "@cobblr/platform-contract/acquisition-source";

export interface EvidenceRow {
  source_kind?: string | null;
  suggested_metadata?: Record<string, unknown> | null;
}

/** Does this capture carry evidence of a purchase: a receipt or order
 *  session, or the person's own words? */
export function hasPurchaseEvidence(row: EvidenceRow): boolean {
  const meta = row.suggested_metadata ?? {};
  if (meta.source === "receipt" || meta.source === "email") return true;
  if (meta.receipt_group_id || meta.purchases_order_id || meta.receipt_vendor || meta.receipt_order_id) return true;
  // A typed capture or a hint is a person saying so; their words are evidence.
  if (row.source_kind === "note" || row.source_kind === "text") return true;
  if (typeof meta.user_hint === "string" && meta.user_hint.trim()) return true;
  return false;
}

interface CandidateLike {
  fields?: Record<string, unknown>;
}

/**
 * Strip the purchase fields a candidate carries when the capture holds no
 * purchase evidence, except the ones `evidence` stamped (a listing's). Mutates in place. Returns the names it removed (with
 * the values, for the log), empty when nothing was.
 */
export function stripUnsupportedPurchaseFields(row: EvidenceRow, candidates: CandidateLike[], evidence: FieldProvenanceMap = {}): string[] {
  if (hasPurchaseEvidence(row)) return [];
  const removed: string[] = [];
  for (const cand of candidates) {
    const fields = cand.fields;
    if (!fields) continue;
    for (const name of Object.keys(fields)) {
      if (!isPurchaseField(name)) continue;
      // What a listing screenshot printed (the shop, the seller, the price)
      // was stamped as evidence a moment ago and stays; only the model's own
      // guesses about the purchase go (#3853).
      if (evidence[name]?.by === "evidence") continue;
      const v = fields[name];
      if (v === null || v === undefined || v === "") continue;
      removed.push(`${name}=${String(v)}`);
      delete fields[name];
    }
  }
  return removed;
}

export interface SiblingRow {
  id: string;
  suggested_name: string | null;
  suggested_candidates: unknown;
  suggested_metadata?: Record<string, unknown> | null;
}

const sameName = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

const valueKey = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : JSON.stringify(v));

/** A stored candidate list as an array. jsonb reaches us parsed under `pg`,
 *  but a JSON.stringify'd write read straight back can arrive as a string;
 *  a string read as "no candidates" would hide every disagreement. */
function candidateList(raw: unknown): Array<{ fields?: Record<string, unknown> }> {
  if (Array.isArray(raw)) return raw as Array<{ fields?: Record<string, unknown> }>;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as Array<{ fields?: Record<string, unknown> }>) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** Fields each piece reads off its own crop, not off the product: two balls
 *  of one yarn are two colourways, two dye lots. The twin rule leaves these
 *  alone; everything else on a product is one fact for both twins. */
export const PER_UNIT_FIELD_NAMES = /^(colou?r|colou?rway|shade|dye_lot|lot|batch|vintage|year_made|serial(?:_number)?|remaining|length_remaining|condition|notes?)$/;

/**
 * Which identity fields this row and its same-named siblings disagree on.
 * The model saw the same balls and answered once, so a twin field is kept
 * only when every routed twin carries the same value: two values, or a
 * value beside a blank, is the same contradiction (a twin with no
 * candidates yet has not answered and does not count). Per-unit fields
 * are each piece's own. Fields already found in disagreement on any of
 * them (`split_disagreed`) stay disagreed, so a re-run of one child cannot
 * quietly fill what the other was blanked for.
 */
export function siblingDisagreements(
  mine: { suggested_name: string | null; candidates: CandidateLike[]; suggested_metadata?: Record<string, unknown> | null },
  siblings: SiblingRow[],
): string[] {
  const out = new Set<string>();
  const prior = (m: Record<string, unknown> | null | undefined) =>
    Array.isArray(m?.split_disagreed) ? (m!.split_disagreed as unknown[]).filter((k): k is string => typeof k === "string") : [];
  for (const k of prior(mine.suggested_metadata)) out.add(k);
  const my = mine.candidates[0]?.fields ?? {};
  const filled = (v: unknown) => v !== null && v !== undefined && v !== "";
  for (const sib of siblings) {
    if (!sameName(mine.suggested_name, sib.suggested_name)) continue;
    for (const k of prior(sib.suggested_metadata)) out.add(k);
    const list = candidateList(sib.suggested_candidates);
    if (!list.length) continue; // not routed yet: no answer to disagree with
    const theirs = list[0]?.fields ?? {};
    for (const k of new Set([...Object.keys(my), ...Object.keys(theirs)])) {
      if (PER_UNIT_FIELD_NAMES.test(k)) continue;
      const v = my[k];
      const t = theirs[k];
      if (!filled(v) && !filled(t)) continue;
      if (!filled(v) || !filled(t) || valueKey(v) !== valueKey(t)) out.add(k);
    }
  }
  return [...out].sort();
}

/** Blank the named fields on every candidate. Mutates; returns how many
 *  values it removed. */
export function blankFields(candidates: CandidateLike[], names: readonly string[]): number {
  let n = 0;
  for (const cand of candidates) {
    if (!cand.fields) continue;
    for (const k of names) {
      if (k in cand.fields) {
        delete cand.fields[k];
        n++;
      }
    }
  }
  return n;
}

/** Field names as a person reads them: "weight_class" is "weight class". */
const humanField = (k: string): string => k.replace(/_/g, " ");

/** The sentence a child carries when the photo gave its twins two answers. */
export function siblingReviewWords(fields: readonly string[]): string {
  if (!fields.length) return "";
  const list = fields.map(humanField);
  const named = list.length === 1 ? list[0]! : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
  return `One photo, two answers for ${named} on these pieces. Choose ${list.length === 1 ? "it" : "them"} yourself.`;
}

// ── Who put a value there, kept across every re-run (#3008) ──────────────
//
// A person's answer for a field of a pending row lives in user_fields
// (services/user-fields.ts) and is merged over the top route on every read,
// so no pass here touches it; its `person` stamp is what the passes and the
// confirm read to keep their hands off.

import { WEB_FACT_FROM } from "@cobblr/platform-contract/web-fact";
import { userFieldsOf } from "./user-fields.js";
import { BRAND_FIELD_NAMES, CREATOR_FIELD_NAMES, IDENTIFIER_FIELD_NAMES, brandsAgree, evidenceFactsOf, namesAgree } from "@cobblr/platform-contract/scan-evidence";

/** A menu field as the stamping needs it. */
interface RoledFieldLike {
  name: string;
  field_role?: string | null;
}

/**
 * The stamps to persist after a match: the person's, kept as they were; the
 * evidence stamps the receipt pass returned; and an `inference` stamp on any
 * purchase-source field the top route filled that nothing else vouches for.
 * A field the route no longer fills loses its non-person stamp, so the map
 * says what stands, not what once did.
 */
/** Facts about the row itself, not fields of its route: what a person said of
 *  them (the name they gave or turned down, the count, the part number in a
 *  hint) is never in user_fields, and a re-match that rebuilt the map from
 *  user_fields alone wiped it, so a count the person set read as unclaimed and
 *  the next label read could replace it (#4552). */
const PERSON_ROW_FACTS = new Set(["name", "quantity", "identifier", "lot", "year_made"]);

export function provenanceStamps(opts: {
  meta: Record<string, unknown> | null | undefined;
  candidates: Array<CandidateLike & { inferred?: unknown }>;
  evidence: FieldProvenanceMap;
  /** The top route's table fields, for the roles; names decide otherwise. */
  tableFields?: readonly RoledFieldLike[];
  /** The top route's fields as stored BEFORE this match: a guess the
   *  evidence displaced on an earlier run, or one this run's router did not
   *  repeat, stays on the record as `replaced` rather than vanishing. */
  priorFields?: Record<string, unknown> | null;
  /** The row's columns the evidence is read from: its picture (what the
   *  photo read is about) and its name (the catalog's title). */
  row?: { image_file_id?: string | null; suggested_name?: string | null; barcode_text?: string | null };
}): FieldProvenanceMap {
  const prior = fieldProvenanceOf(opts.meta);
  const person = userFieldsOf(opts.meta)?.values ?? {};
  const evidence = purchaseEvidenceOf(opts.meta);
  const out: FieldProvenanceMap = {};
  for (const [name, stamp] of Object.entries(prior)) {
    if (stamp.by === "person" && (name in person || PERSON_ROW_FACTS.has(name))) out[name] = stamp;
  }
  const top = opts.candidates[0]?.fields;
  const byName = new Map((opts.tableFields ?? []).map((f) => [f.name, f]));
  for (const [name, stamp] of Object.entries(opts.evidence)) {
    if (out[name]) continue;
    const was = opts.priorFields?.[name];
    const f = byName.get(name) ?? { name };
    const displaced =
      stamp.replaced ??
      prior[name]?.replaced ??
      (was !== null && was !== undefined && String(was).trim() !== "" && isAcquiredFromField(f) && acquisitionSourceConflict(name, was, evidence)
        ? String(was)
        : undefined);
    out[name] = displaced ? { ...stamp, replaced: displaced } : stamp;
  }
  if (!top) return out;
  // Every other field the route filled gets its standing from where its
  // value can be found (#3070): the code's decode, what the photo read as
  // printed, the catalog's own text, the person's hint; a field the model
  // listed as completed from its knowledge is an inference from knowledge,
  // and one nothing vouches for is the router's. A purchase-source field
  // keeps its role on the stamp, as the acquisition check reads it.
  const listedInferred = new Set(Array.isArray(opts.candidates[0]?.inferred) ? (opts.candidates[0]!.inferred as unknown[]).filter((n): n is string => typeof n === "string") : []);
  const facts = evidenceFactsOf({ image_file_id: opts.row?.image_file_id ?? null, suggested_metadata: opts.meta, suggested_candidates: opts.candidates });
  const catalogText = catalogTextOf(opts.meta, opts.row?.suggested_name ?? null);
  const hint = typeof opts.meta?.user_hint === "string" ? opts.meta.user_hint : "";
  for (const [name, value] of Object.entries(top)) {
    if (out[name] || value === null || value === undefined || value === "") continue;
    // Found on a page, and still what the row said before this match: the page
    // stays its source (web-fact.ts).
    const was = prior[name];
    if (was?.by === "inference" && was.from === WEB_FACT_FROM && String(opts.priorFields?.[name] ?? "") === String(value)) {
      out[name] = was;
      continue;
    }
    const f = byName.get(name) ?? { name };
    const role = purchaseFieldRole(f);
    const withRole = role && (isAcquiredFromField(f) || isSellerField(f)) ? { role } : {};
    const claimed = String(value);
    const fact = facts.find((x) => x.field === name && valueAgrees(name, claimed, x.value));
    if (fact) out[name] = { by: "evidence", from: fact.source, ...withRole };
    else if (listedInferred.has(name)) out[name] = { by: "inference", from: "model", ...withRole };
    else if (hint && containsWhole(hint, claimed)) out[name] = { by: "evidence", from: "hint", ...withRole };
    // An identifier in the catalog's text vouches only when the catalog was
    // reached from the item's own code; found by searching a description, it
    // is whatever the search found first (#3613, #3647).
    else if (containsWhole(catalogText, claimed) && (!IDENTIFIER_FIELD_NAMES.test(name) || !!opts.row?.barcode_text)) out[name] = { by: "evidence", from: "catalog", ...withRole };
    else if (IDENTIFIER_FIELD_NAMES.test(name) && containsWhole(catalogText, claimed)) out[name] = { by: "inference", from: "catalog search", ...withRole };
    else out[name] = { by: "inference", from: "router", ...withRole };
  }
  return out;
}

/** The catalog's own words about the code: the lookup's title (the row's
 *  name), its description, and the raw payload it came with. */
function catalogTextOf(meta: Record<string, unknown> | null | undefined, name: string | null): string {
  const m = meta ?? {};
  const parts = [name ?? "", typeof m.description === "string" ? m.description : "", typeof m.category === "string" ? m.category : ""];
  const raw = m.raw;
  if (raw && typeof raw === "object") {
    try {
      parts.push(JSON.stringify(raw));
    } catch {
      /* a payload that cannot be stringified says nothing */
    }
  } else if (typeof raw === "string") parts.push(raw);
  return parts.join("\n");
}

/** A value read off the evidence, whole, between word breaks: "АСТ" is in
 *  "Издательство АСТ, 2001" and "20" is not in "2001". */
function containsWhole(haystack: string, value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v.length < 2) return false;
  const h = haystack.toLowerCase();
  let i = h.indexOf(v);
  const wordy = (c: string) => /[\p{L}\p{N}]/u.test(c);
  while (i >= 0) {
    const before = i === 0 ? "" : h[i - 1]!;
    const after = i + v.length >= h.length ? "" : h[i + v.length]!;
    if (!wordy(before) && !wordy(after)) return true;
    i = h.indexOf(v, i + 1);
  }
  return false;
}

/** A route's value against a fact of the same field: a name by its people
 *  (the same author across scripts), a code by its characters. */
function valueAgrees(field: string, claimed: string, fact: string): boolean {
  if (CREATOR_FIELD_NAMES.test(field)) return namesAgree(claimed, fact);
  if (BRAND_FIELD_NAMES.test(field)) return brandsAgree(claimed, fact);
  const key = (v: string) => v.toLowerCase().replace(/[\s.\-_/]+/g, "");
  return key(claimed) === key(fact);
}
