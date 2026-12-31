// The fields a scan could not fill, looked up after it is stored.
//
// The match fills what the workspace, the instance and the listing already
// know (fillFromWhatIsKnown). What is still empty is asked of the web once per
// product (product-research.ts), detached, one product at a time, so no scan is
// slower for it. The answer lands on the inbox row, or on the record when the
// row was filed meanwhile, and only ever into a field that is still empty and
// that no person has touched.
//
// Asked only about a name a catalog, the barcode network or a confident reading
// gave: a name a person typed may be private.

import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { FIELD_PROVENANCE_KEY, fieldProvenanceOf, type FieldProvenance, type FieldProvenanceMap } from "@cobblr/platform-contract/acquisition-source";
import { personNameOf } from "@cobblr/platform-contract/display-identity";
import { ENTITY_SAVED_EVENT, type EntitySavedEvent } from "@cobblr/platform-contract/entity-saved";
import { modelKeyOf } from "@cobblr/platform-contract/fact-scope";
import { FILED_INTO_KEY } from "@cobblr/platform-contract/scan-triage";
import { SYSTEM_VIEWER } from "@cobblr/platform-contract/entity-resolvers";
import { webFactStamp, type WebFactSource } from "@cobblr/platform-contract/web-fact";
import type { CoreScanDB } from "../db.js";
import { webSearchEnabled } from "./barcode-lookup.js";
import { searchText } from "./ddg-images.js";
import { mergeMetaMaps } from "./metadata.js";
import { listingFacts, listingTexts } from "./listing-facts.js";
import { forgetModelFacts, recordModelFacts } from "./model-facts.js";
import { blank, explainFill, fillRecord, heldOf, personsOf, RESEARCHED_KEY, type GivenValue } from "./product-fill.js";
import { forgetProductFacts, isMiss, MISS_LIFETIME_MS, productFactKey, readProductFacts, writeProductFacts, writeProductMisses } from "./product-facts-store.js";
import { researchable, researchProduct, type FoundFact, type ResearchDoors, type ResearchField } from "./product-research.js";
import { userFieldsOf } from "./user-fields.js";
import { replayingWeb } from "./web-replay.js";

type Db = Kysely<CoreScanDB>;

const DEFAULT_DAILY = 200;

/** How many products a workspace may have looked up in a day. Blank is the
 *  default (compose passes an unset variable as ""), 0 turns research off, and
 *  anything else that is not a whole number refuses boot with what it got. */
export function parseResearchDaily(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_DAILY;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`COBBLR_SCAN_RESEARCH_DAILY must be a whole number of products a day, 0 to turn research off, or unset for ${DEFAULT_DAILY}; got "${raw}".`);
  }
  return n;
}
export const RESEARCH_DAILY = parseResearchDaily(process.env.COBBLR_SCAN_RESEARCH_DAILY);

/** What the row keeps of a look-up: when it was asked and about which name, and
 *  the fields nobody answered. */
export const RESEARCH_KEY = "research";
export { RESEARCHED_KEY };

export interface ResearchStamp {
  asked_at?: string;
  name?: string;
  missed?: string[];
  read_by?: "code" | "ai";
  /** An item filed a while ago: what was found and is in no shared store. It is
   *  only offered, so this row is where the next look-up reads that it was
   *  answered. */
  found?: Researched;
}
/** By field; `kind` is the list it was found for. */
export type Researched = Record<string, { value: string | number; web: WebFactSource; kind: string }>;

export const researchStampOf = (meta: unknown): ResearchStamp => ((meta as Record<string, unknown> | null)?.[RESEARCH_KEY] as ResearchStamp | undefined) ?? {};
export const researchedOf = (meta: unknown): Researched => ((meta as Record<string, unknown> | null)?.[RESEARCHED_KEY] as Researched | undefined) ?? {};

const ofKind = (found: Researched, kind: string): Researched => Object.fromEntries(Object.entries(found).filter(([, r]) => r.kind === kind));
const foundFor = (meta: unknown, kind: string): Researched => ofKind(researchedOf(meta), kind);

/** The list a row goes to, as research reads it. */
export interface ResearchTable {
  kind: string;
  /** The bundle that made the list: its name in every workspace. */
  bundle: string | null;
  fields: ResearchField[];
  listWords: string[];
}

/** A scan-menu entry as a table to research. */
export function tableOfEntry(entry: {
  kind: string;
  noun: string;
  label: string;
  fields: ReadonlyArray<ResearchField>;
  scan_keywords?: readonly string[];
  from_bundles?: readonly string[];
  bundle_external_id?: string;
}): ResearchTable {
  return {
    kind: entry.kind,
    bundle: entry.from_bundles?.[0] ?? entry.bundle_external_id ?? null,
    fields: [...entry.fields],
    listWords: [entry.noun, entry.label, ...(entry.scan_keywords ?? [])],
  };
}

export const webOf = (f: { sites: ReadonlyArray<{ host: string; url: string; words: string }>; others: ReadonlyArray<{ value: string | number; host: string }> }): WebFactSource => ({
  host: f.sites[0]!.host,
  url: f.sites[0]!.url,
  ...(f.sites[0]!.words ? { words: f.sites[0]!.words } : {}),
  ...(f.others.length ? { others: f.others.map((o) => ({ value: String(o.value), host: o.host })) } : {}),
});

/** A list whose choices are closed takes only one of them: this workspace may
 *  have taken out one another still has. */
export function fits(field: ResearchField, value: string | number): boolean {
  if (!field.choices?.length || field.learns) return true;
  return field.choices.some((c) => c.toLowerCase() === String(value).toLowerCase());
}

// ── what is already known, at the match ──────────────────────────────────

interface ScanRow {
  barcode_text: string | null;
  suggested_name: string | null;
  suggested_metadata: unknown;
}

/** Fill the route's empty product fields from what this instance has already
 *  looked up and from the listing the row carries. Stamps what it fills.
 *  Mutates the candidate and the stamps; returns the names it filled. */
export async function fillFromWhatIsKnown(opts: {
  row: ScanRow;
  candidate: { fields?: Record<string, unknown> };
  table: ResearchTable;
  provenance: FieldProvenanceMap;
}): Promise<{ filled: string[]; researched: Researched }> {
  const { row, table, provenance } = opts;
  const fields = (opts.candidate.fields ??= {});
  const person = userFieldsOf(row.suggested_metadata)?.values ?? {};
  const open = () => researchable(table.fields, { ...fields, ...person });
  const filled: string[] = [];
  const researched: Researched = {};
  const key = productFactKey(row.barcode_text);

  const known: Researched = {};
  if (key && table.bundle && open().length) {
    for (const [name, e] of Object.entries(await readProductFacts(key, table.bundle))) if (!isMiss(e)) known[name] = { value: e.value, web: webOf(e), kind: table.kind };
  } else if (!key && researchStampOf(row.suggested_metadata).name === row.suggested_name) {
    Object.assign(known, foundFor(row.suggested_metadata, table.kind));
  }
  for (const f of open()) {
    const k = known[f.name];
    if (!k || !fits(f, k.value)) continue;
    fields[f.name] = k.value;
    provenance[f.name] = webFactStamp(k.web);
    researched[f.name] = k;
    filled.push(f.name);
  }

  const said = listingFacts(listingTexts(row), open(), {});
  for (const [name, value] of Object.entries(said)) {
    fields[name] = value;
    provenance[name] = listingStamp(row);
    filled.push(name);
  }
  return { filled, researched };
}

// ── whether a name may be asked about ────────────────────────────────────

const CATALOGS = new Set(["upcitemdb", "go-upc", "openfoodfacts", "openproductsfacts", "openbeautyfacts"]);
const READINGS = new Set(["web-search", "photo", "vision", "vision-split", "crop"]);
/** The confidence at which the web search calls a name corroborated (enrich.ts). */
const CORROBORATED = 0.6;

/** Whether the row's name came from somewhere it may be sent back to: a
 *  catalog or the barcode network for a product's own code, or a reading at
 *  the confidence a web name is trusted at. Never a name a person gave, a
 *  note's, a receipt line's or one of the workspace's own records'. Pure. */
export function nameMayBeSearched(row: ScanRow & { ai_confidence?: unknown; source_kind?: string | null }): boolean {
  const meta = (row.suggested_metadata ?? {}) as { source?: unknown; identified_by?: unknown; photo_check_pending?: unknown; raw?: unknown; user_hint?: unknown };
  if (!row.suggested_name?.trim() || personNameOf(meta as Record<string, unknown>)) return false;
  if (row.source_kind === "note" || row.source_kind === "text") return false;
  if (meta.identified_by === "your_records" || meta.photo_check_pending === true || (typeof meta.user_hint === "string" && meta.user_hint.trim())) return false;
  const source = typeof meta.source === "string" ? meta.source : "";
  if (READINGS.has(source)) return Number(row.ai_confidence ?? 0) >= CORROBORATED;
  const raw = (meta.raw ?? {}) as { bidb?: unknown; resolver?: unknown };
  return !!productFactKey(row.barcode_text) && (CATALOGS.has(source) || source.startsWith("decoder:") || !!raw.bidb || !!raw.resolver);
}

// ── the look-up ──────────────────────────────────────────────────────────

export interface ResearchJob {
  orgId: string;
  itemId: string;
  userId?: string | null;
  /** The list the match routed to. Left out, it is read from the row. */
  table?: ResearchTable;
  /** An item filed a while ago: its answer is offered, never written
   *  (missing-details.ts), and it is asked only after the day's scans. */
  offer?: boolean;
  /** Told once, when an offered look-up ended. */
  ended?: (how: ResearchEnd) => Promise<void>;
}

/** answered: asked now, and somebody said. nothing: no field left to ask
 *  about, or no name that may be sent. refused: the engine would not answer.
 *  failed: this one look-up broke. limit: the day's share is spent. */
export type ResearchEnd = "answered" | "nothing" | "refused" | "failed" | "limit";

/** What a look-up found out about a product, told to whoever offers it to
 *  records already filed. */
export interface ProductAnswered {
  orgId: string;
  /** The product's code when the answer is kept by it; null for an item
   *  looked up by its name. */
  key: string | null;
  /** The record the item became, when it is one. */
  record: { kind: string; id: string } | null;
  facts: Researched;
}
const listeners: Array<(a: ProductAnswered) => Promise<void>> = [];
export const whenAnswered = (fn: (a: ProductAnswered) => Promise<void>): void => void listeners.push(fn);
async function tell(a: ProductAnswered): Promise<void> {
  for (const fn of listeners) await fn(a).catch((err: Error) => console.warn("[core-scan] offering a product's details:", err.message));
}

export interface ResearchDeps {
  doors?: ResearchDoors;
  daily?: number;
  now?: () => number;
}

const ASK_DEADLINE_MS = 60_000;

/** Whether this person has an AI here that would answer a small text call. */
export async function aiAnswers(orgId: string, userId: string | null): Promise<boolean> {
  return platform()
    .ai.chainFor(orgId, userId, "identify-from-text", { limit: 1 })
    .then((c) => c.steps.length > 0)
    .catch(() => false);
}

async function liveDoors(job: ResearchJob): Promise<ResearchDoors> {
  const search: ResearchDoors["search"] = (q) => searchText(q, 10);
  if (!(await aiAnswers(job.orgId, job.userId ?? null))) return { search, ask: null };
  return {
    search,
    ask: async (system, user, schema) => {
      const call = platform()
        .ai.invoke({
          orgId: job.orgId,
          userId: job.userId ?? undefined,
          capability: "identify-from-text",
          input: { output_schema: schema, messages: [{ role: "system", content: system }, { role: "user", content: user }] },
          config: { temperature: 0 },
          noAi: { heuristic: "what code reads off the pages, and the fields it could not read stay empty" },
          source: { kind: "core-scan:research", id: job.itemId },
        })
        .then((r) => r.text ?? null);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ASK_DEADLINE_MS);
      });
      try {
        return await Promise.race([call, late]);
      } finally {
        clearTimeout(timer);
        call.catch(() => {});
      }
    },
  };
}

const dbFor = async (orgId: string) => (await platform().tenants.getDb(orgId)) as unknown as Db;

export type ScanItemRow = {
  id: string;
  status: string;
  barcode_text: string | null;
  suggested_name: string | null;
  suggested_manufacturer: string | null;
  suggested_metadata: unknown;
  suggested_candidates: unknown;
  source_kind: string | null;
  ai_confidence: unknown;
  target_kind: string | null;
  target_entity_id: string | null;
};
export const ROW = ["id", "status", "barcode_text", "suggested_name", "suggested_manufacturer", "suggested_metadata", "suggested_candidates", "source_kind", "ai_confidence", "target_kind", "target_entity_id"] as const;

const readRow = async (db: Db, id: string) => (await db.selectFrom("core_scan_inbox_items").select(ROW).where("id", "=", id).executeTakeFirst()) as ScanItemRow | undefined;

interface StoredCandidate {
  kind?: string | null;
  label?: string | null;
  from_bundle?: string;
  bundle_external_id?: string;
  fields?: Record<string, unknown>;
}
function candidatesOf(row: Pick<ScanItemRow, "suggested_candidates">): StoredCandidate[] {
  const raw = typeof row.suggested_candidates === "string" ? (JSON.parse(row.suggested_candidates) as unknown) : row.suggested_candidates;
  return Array.isArray(raw) ? (raw as StoredCandidate[]) : [];
}

/** The record a filed row became, or null while it waits. */
export function filedRecord(row: Pick<ScanItemRow, "status" | "target_entity_id" | "target_kind" | "suggested_metadata">): { kind: string; id: string } | null {
  if (row.status !== "resolved" || !row.target_entity_id) return null;
  const into = (row.suggested_metadata as Record<string, unknown> | null)?.[FILED_INTO_KEY] as { kind?: unknown } | undefined;
  const kind = typeof into?.kind === "string" && into.kind ? into.kind : row.target_kind;
  return kind ? { kind, id: row.target_entity_id } : null;
}

type MetaDb = Kysely<{
  module_field_defs: {
    org_id: string;
    entity_kind: string;
    name: string;
    display_label: string | null;
    type: string;
    unit: string | null;
    help: string | null;
    choices: string[] | null;
    learns: boolean | null;
    renderer: string | null;
    field_role: string | null;
    fact_scope: string | null;
  };
}>;

/** The fields each of these lists has, as research reads them. */
export async function fieldsOfKinds(orgId: string, kinds: readonly string[]): Promise<Map<string, ResearchField[]>> {
  const out = new Map<string, ResearchField[]>();
  if (!kinds.length) return out;
  const defs = await (platform().db.meta as unknown as MetaDb)
    .selectFrom("module_field_defs")
    .select(["entity_kind", "name", "display_label", "type", "unit", "help", "choices", "learns", "renderer", "field_role", "fact_scope"])
    .where("org_id", "=", orgId)
    .where("entity_kind", "in", [...kinds])
    .execute();
  for (const { entity_kind, ...d } of defs) out.set(entity_kind, [...(out.get(entity_kind) ?? []), { ...d, label: d.display_label || d.name }]);
  return out;
}

/** The bundle that made a list, by the list's own name: a scan routed before
 *  its routes carried the bundle still finds what is known of its product. */
export async function bundleOfKind(orgId: string, kind: string): Promise<string | null> {
  return (await platform().instances.madeBy(orgId)).get(kind.split(":")[0]!)?.[0] ?? null;
}

/** The list a stored row goes to, read from the workspace. */
async function tableOfRow(orgId: string, row: ScanItemRow): Promise<ResearchTable | null> {
  const candidates = candidatesOf(row);
  const kind = filedRecord(row)?.kind ?? candidates[0]?.kind;
  if (!kind) return null;
  const from = candidates.find((c) => c.kind === kind);
  const category = (row.suggested_metadata as { category?: unknown } | null)?.category;
  return {
    kind,
    bundle: from?.from_bundle ?? from?.bundle_external_id ?? (await bundleOfKind(orgId, kind)),
    fields: (await fieldsOfKinds(orgId, [kind])).get(kind) ?? [],
    listWords: [kind.split(":")[0]!, from?.label ?? "", typeof category === "string" ? category : ""].filter(Boolean),
  };
}

/** What a row that still waits holds: read off the row alone, so it can be
 *  asked while the row is locked. */
const heldWhileWaiting = (row: ScanItemRow) => ({
  values: { ...(candidatesOf(row)[0]?.fields ?? {}), ...(userFieldsOf(row.suggested_metadata)?.values ?? {}) } as Record<string, unknown>,
  persons: personsOf(fieldProvenanceOf(row.suggested_metadata as Record<string, unknown> | null)),
});

/** What the row, or the record it became, holds now, and the fields a person
 *  has had their hands on (a value they cleared stays cleared). */
async function heldValues(orgId: string, row: ScanItemRow): Promise<{ values: Record<string, unknown>; persons: Set<string> } | null> {
  const filed = filedRecord(row);
  if (!filed) return row.status === "pending" ? heldWhileWaiting(row) : null;
  // SYSTEM-READ: a field hidden from the person who scanned is not an empty one.
  const rec = await platform().entities.lookup(orgId, filed.kind, filed.id, SYSTEM_VIEWER);
  return rec ? heldOf(rec) : null;
}

/** Put what was found on the row, or on the record it became. */
async function land(job: ResearchJob, table: ResearchTable, facts: Readonly<Researched>): Promise<string[]> {
  const names = Object.keys(facts);
  if (!names.length) return [];
  const db = await dbFor(job.orgId);
  const landed = await db.transaction().execute(async (trx) => {
    const row = (await trx.selectFrom("core_scan_inbox_items").select(ROW).where("id", "=", job.itemId).forUpdate().executeTakeFirst()) as ScanItemRow | undefined;
    if (!row || row.status !== "pending") return null;
    const candidates = candidatesOf(row);
    const top = candidates[0];
    if (!top || top.kind !== table.kind) return [];
    const held = heldWhileWaiting(row);
    const open = names.filter((n) => blank(held.values[n]) && !held.persons.has(n));
    if (!open.length) return [];
    top.fields = { ...(top.fields ?? {}), ...Object.fromEntries(open.map((n) => [n, facts[n]!.value])) };
    await trx
      .updateTable("core_scan_inbox_items")
      .set({
        // jsonb-replace-ok: the row's own candidate list, read under the lock above and changed only in empty fields
        suggested_candidates: JSON.stringify(candidates) as never,
        suggested_metadata: mergeMetaMaps({
          [FIELD_PROVENANCE_KEY]: Object.fromEntries(open.map((n) => [n, webFactStamp(facts[n]!.web)])),
          [RESEARCHED_KEY]: Object.fromEntries(open.map((n) => [n, facts[n]])),
        }) as never,
        updated_at: new Date(),
      })
      .where("id", "=", job.itemId)
      .execute();
    return open;
  });
  if (landed) {
    if (landed.length) {
      const labels = table.fields.filter((f) => landed.includes(f.name));
      await explainFill(job.orgId, { module: "core-scan", entityType: "item", entityId: job.itemId }, labels.map((f) => ({ name: f.name, label: f.label, native: false, value: facts[f.name]!.value, from: facts[f.name]!.web.host })));
    }
    return landed;
  }
  return landOnRecord(job, table, facts);
}

/** What the listing on the row says of itself: from the catalog when the code
 *  brought it, else read from its words. */
const listingStamp = (row: ScanRow): FieldProvenance => (row.barcode_text ? { by: "evidence", from: "catalog" } : { by: "inference", from: "router" });

async function landOnRecord(job: ResearchJob, table: ResearchTable, facts: Readonly<Record<string, GivenValue>>): Promise<string[]> {
  const db = await dbFor(job.orgId);
  const row = await readRow(db, job.itemId);
  const filed = row ? filedRecord(row) : null;
  if (!row || !filed || filed.kind !== table.kind) return [];
  const landed = await fillRecord({ orgId: job.orgId, record: { ...filed, base: row.target_kind ?? filed.kind }, fields: table.fields, facts, itemId: job.itemId });
  return landed.map((x) => x.name);
}

/** How many products this workspace has had looked up since midnight UTC. */
async function askedToday(db: Db, now: number): Promise<number> {
  const day = new Date(now).toISOString().slice(0, 10);
  const r = await db
    .selectFrom("core_scan_inbox_items")
    .select(sql<string>`count(*)`.as("n"))
    .where(sql<boolean>`suggested_metadata->'research'->>'asked_at' >= ${day}`)
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}

async function stampResearch(db: Db, itemId: string, stamp: ResearchStamp): Promise<void> {
  await db
    .updateTable("core_scan_inbox_items")
    .set({ suggested_metadata: sql`coalesce(suggested_metadata, '{}'::jsonb) || ${JSON.stringify({ [RESEARCH_KEY]: stamp })}::jsonb` as never })
    .where("id", "=", itemId)
    .execute();
}

/** Look up one row's empty product fields, and put what is found where the row
 *  is by then. Returns the fields filled. */
export async function researchItem(job: ResearchJob, deps: ResearchDeps = {}): Promise<string[]> {
  return (await lookUp(job, deps)).filled;
}

/** The part of a day's look-ups that items filed long ago may take. The rest
 *  waits for scans, so a morning of old records never leaves an evening's
 *  shopping unanswered. */
const OLD_SHARE = 0.5;

async function mayAskNow(job: ResearchJob, db: Db, daily: number, now: number): Promise<boolean> {
  const asked = await askedToday(db, now);
  return job.offer ? asked + scansInLine(job.orgId) < Math.floor(daily * OLD_SHARE) : asked < daily;
}

async function lookUp(job: ResearchJob, deps: ResearchDeps): Promise<{ filled: string[]; end: ResearchEnd }> {
  const now = deps.now ?? Date.now;
  const db = await dbFor(job.orgId);
  const row = await readRow(db, job.itemId);
  const old = job.offer && row ? filedRecord(row) : null;
  if (!row || (job.offer && !old)) return { filled: [], end: "nothing" };
  const table = job.table && !filedRecord(row) ? job.table : await tableOfRow(job.orgId, row);
  const held = table ? await heldValues(job.orgId, row) : null;
  if (!table || !held) return { filled: [], end: "nothing" };
  const empty = researchable(table.fields, held.values).filter((f) => !held.persons.has(f.name));
  // Filed before its match was in: what the listing says never reached the
  // record. One filed long ago is only offered values, never written to.
  const said = filedRecord(row) && !job.offer ? listingFacts(listingTexts(row), empty, {}) : {};
  const told = Object.keys(said).length
    ? await landOnRecord(job, table, Object.fromEntries(Object.entries(said).map(([n, value]) => [n, { value, stamp: listingStamp(row), from: "the listing" }])))
    : [];
  const wanted = empty.filter((f) => !told.includes(f.name));
  if (!wanted.length) return { filled: told, end: "nothing" };

  const key = productFactKey(row.barcode_text);
  const stamp = researchStampOf(row.suggested_metadata);
  const lately = stamp.name === row.suggested_name && now() - Date.parse(stamp.asked_at ?? "") < MISS_LIFETIME_MS;
  const facts: Researched = lately ? ofKind(stamp.found ?? {}, table.kind) : {};
  const misses = new Map<string, "code" | "ai">();
  if (key && table.bundle) {
    for (const [name, e] of Object.entries(await readProductFacts(key, table.bundle, now()))) {
      if (isMiss(e)) misses.set(name, e.read_by);
      else facts[name] = { value: e.value, web: webOf(e), kind: table.kind };
    }
  } else if (lately) {
    Object.assign(facts, foundFor(row.suggested_metadata, table.kind));
    for (const name of stamp.missed ?? []) misses.set(name, stamp.read_by ?? "code");
  }
  const known: Researched = Object.fromEntries(wanted.flatMap((f) => (facts[f.name] && fits(f, facts[f.name]!.value) ? [[f.name, facts[f.name]!]] : [])));
  const answeredBy = key && table.bundle ? key : null;
  const put = async (found: Researched) => (old ? [] : land(job, table, found));
  const filled = [...told, ...(await put(known))];
  if (old && Object.keys(known).length) await tell({ orgId: job.orgId, key: answeredBy, record: old, facts: known });

  const unknown = wanted.filter((f) => !facts[f.name]);
  const daily = deps.daily ?? RESEARCH_DAILY;
  if (!unknown.length || !(deps.doors || researchOn()) || !nameMayBeSearched(row)) return { filled, end: "nothing" };
  if (!(await mayAskNow(job, db, daily, now()))) return { filled, end: "limit" };
  const doors = deps.doors ?? (await liveDoors(job));
  // Nobody answered it lately. What only code has read, a model may still.
  const ask = unknown.filter((f) => !misses.has(f.name) || (misses.get(f.name) === "code" && !!doors.ask));
  if (!ask.length) {
    // Asked by somebody else's scan of it: the row still says what is missing,
    // for the line that tells a person an AI would read more.
    const missed = unknown.map((f) => f.name);
    if (missed.join() !== (stamp.missed ?? []).join()) await stampResearch(db, job.itemId, { ...stamp, name: row.suggested_name!, missed, read_by: missed.some((n) => misses.get(n) === "code") ? "code" : "ai" });
    return { filled, end: "nothing" };
  }

  const before = lately ? (stamp.found ?? {}) : {};
  const asked: ResearchStamp = { asked_at: new Date(now()).toISOString(), name: row.suggested_name!, ...(Object.keys(before).length ? { found: before } : {}) };
  await stampResearch(db, job.itemId, asked);
  const answer = await researchProduct({ name: row.suggested_name!, brand: row.suggested_manufacturer, listWords: table.listWords }, table.fields, ask, doors);
  if (!answer) return { filled, end: "refused" };

  const after = await dbFor(job.orgId);
  const shared = await keep(job, after, { key, table, name: row.suggested_name!, found: answer.found, missed: answer.missed, readBy: answer.readBy, now: now() });
  const found: Researched = Object.fromEntries(Object.entries(answer.found).map(([n, f]) => [n, { value: f.value, web: webOf(f), kind: table.kind }]));
  const here = old ? Object.entries(found).filter(([n]) => !shared.includes(n)) : [];
  await stampResearch(after, job.itemId, { ...asked, missed: answer.missed, read_by: answer.readBy, ...(here.length ? { found: { ...before, ...Object.fromEntries(here) } } : {}) });
  const landed = await put(found);
  // Other records of this product, and this one when it was filed long ago.
  if (Object.keys(found).length) {
    const became = old ? null : await readRow(after, job.itemId);
    await tell({ orgId: job.orgId, key: answeredBy, record: old ?? (became ? filedRecord(became) : null), facts: found });
  }
  return { filled: [...filled, ...landed], end: "answered" };
}

/** Keep the answers where the next scan of the product finds them: for the
 *  whole instance by its code, else for this workspace by its name. Returns the
 *  fields kept for the instance. */
async function keep(
  job: ResearchJob,
  db: Db,
  a: { key: string | null; table: ResearchTable; name: string; found: Record<string, FoundFact>; missed: string[]; readBy: "code" | "ai"; now: number },
): Promise<string[]> {
  if (a.key && a.table.bundle) {
    const shared = await writeProductFacts(a.key, a.table.bundle, a.table.fields, a.found, a.now);
    await writeProductMisses(a.key, a.table.bundle, a.missed, a.readBy, a.now);
    return shared;
  }
  const model = modelKeyOf(a.name);
  if (!model) return [];
  const taught = new Map(Object.entries(a.found).map(([n, f]) => [n, { value: f.value, source: "inferred" as const }]));
  await recordModelFacts(db as never, a.table.kind, model, taught, job.itemId);
  return [];
}

// One look-up at a time: a session of forty bottles is forty questions to a
// free engine, and a second bottle of the same wine finds the first one's
// answer waiting. Every scan in line goes before any item filed long ago.
interface Waiting {
  id: string;
  job: ResearchJob;
  deps: ResearchDeps;
}
const scans: Waiting[] = [];
const older: Waiting[] = [];
const waiting = new Set<string>();
let running: Promise<void> | null = null;

const scansInLine = (orgId: string): number => scans.filter((w) => w.job.orgId === orgId).length;

/** Whether anything may be looked up on this instance at all. */
export const researchOn = (): boolean => RESEARCH_DAILY > 0 && (webSearchEnabled() || replayingWeb());

async function runLine(): Promise<void> {
  await Promise.resolve();
  for (let next = scans.shift() ?? older.shift(); next; next = scans.shift() ?? older.shift()) {
    const { id, job, deps } = next;
    // A scan asked about again while it runs is asked again: its fields may
    // have changed. An older item is not: its page asks every few seconds.
    if (!job.offer) waiting.delete(id);
    let end: ResearchEnd = "failed";
    try {
      const done = await lookUp(job, deps);
      end = done.end;
      if (done.filled.length) console.log(`[core-scan] ${job.itemId}: looked up ${done.filled.join(", ")}`);
    } catch (err) {
      console.warn(`[core-scan] ${job.itemId}: product research failed:`, (err as Error).message);
    }
    await job.ended?.(end).catch((err: Error) => console.warn(`[core-scan] ${job.itemId}: noting how its look-up ended:`, err.message));
    if (job.offer) waiting.delete(id);
  }
}

/** Fill this row's empty product fields in the background: from what is known
 *  here, then from the web where that is allowed. Says whether it may look. */
export function startResearch(job: ResearchJob, deps?: ResearchDeps): boolean {
  const on = !!deps || researchOn();
  if (job.offer && !on) return false;
  const id = `${job.offer ? "older" : "scan"}:${job.orgId}:${job.itemId}`;
  if (waiting.has(id)) return on;
  waiting.add(id);
  (job.offer ? older : scans).push({ id, job, deps: deps ?? {} });
  // DETACHED: a web search about a product whose scan is already stored; every field it could fill is empty and the next open of the item asks again
  keepRunning();
  return on;
}

function keepRunning(): void {
  running ??= runLine().finally(() => {
    running = null;
    // One that joined as the line ran out.
    if (scans.length || older.length) keepRunning();
  });
}

/** Settles once nothing is waiting to be looked up. */
export async function researchSettled(): Promise<void> {
  while (running) await running;
}

// ── a correction wins ────────────────────────────────────────────────────

/** Forget what research said for the fields a person has changed on this row
 *  or its record. `now` holds the values as they are; a field it leaves out
 *  was not looked at. Returns the fields forgotten. */
export async function forgetCorrected(orgId: string, itemId: string, now: Readonly<Record<string, unknown>>): Promise<string[]> {
  const db = await dbFor(orgId);
  const row = await readRow(db, itemId);
  if (!row) return [];
  const kind = filedRecord(row)?.kind ?? candidatesOf(row)[0]?.kind;
  const researched = kind ? foundFor(row.suggested_metadata, kind) : {};
  const text = (v: unknown) => String((v && typeof v === "object" ? (v as { text?: unknown }).text : v) ?? "").trim().toLowerCase();
  const changed = Object.keys(researched).filter((n) => n in now && text(now[n]) !== text(researched[n]!.value));
  if (!changed.length || !kind) return [];
  const key = productFactKey(row.barcode_text);
  const from = candidatesOf(row).find((c) => c.kind === kind);
  const bundle = from?.from_bundle ?? from?.bundle_external_id ?? (await bundleOfKind(orgId, kind));
  if (key && bundle) await forgetProductFacts(key, bundle, changed);
  const model = modelKeyOf(row.suggested_name);
  if (model) await forgetModelFacts(db as never, kind, model, changed);
  await db
    .updateTable("core_scan_inbox_items")
    .set({ suggested_metadata: sql`jsonb_set(suggested_metadata, ${`{${RESEARCHED_KEY}}`}::text[], (suggested_metadata->'researched') - ${changed}::text[])` as never })
    .where("id", "=", itemId)
    .execute();
  return changed;
}

/** A person saved a record: a value research gave it that now reads otherwise
 *  is a correction. A value they cleared is one too. */
export async function noteRecordSaved(orgId: string, recordId: string): Promise<string[]> {
  const db = await dbFor(orgId);
  const row = (await db
    .selectFrom("core_scan_inbox_items")
    .select(ROW)
    .where("target_entity_id", "=", recordId)
    .where(sql<boolean>`suggested_metadata->'researched' is not null`)
    .limit(1)
    .executeTakeFirst()) as ScanItemRow | undefined;
  const held = row ? await heldValues(orgId, row) : null;
  if (!row || !held || !filedRecord(row)) return [];
  return forgetCorrected(orgId, row.id, Object.fromEntries(Object.keys(researchedOf(row.suggested_metadata)).map((n) => [n, held.values[n] ?? null])));
}

/** Subscribe to the kernel's signal. Called once at module load. */
export function subscribeResearchCorrections(): void {
  // SAYS-WHY: noteRecordSaved writes no record. It drops a looked-up value from the scan's own bookkeeping and the lookup store after a person changed it, and the person's edit is already on the record's History.
  platform().events.on(ENTITY_SAVED_EVENT, "core-scan", async (payload: unknown) => {
    const e = payload as EntitySavedEvent;
    // The pass's own writes, and every other by code, carry no person.
    if (e.created || !e.userId || e.kind.startsWith("core-scan:")) return;
    await noteRecordSaved(e.orgId, e.id);
  });
}

// ── what an open card or record is told ──────────────────────────────────

/** Whether a page's answer is still out of reach without an AI: the search ran,
 *  only code read it, and a field it could not read is still empty. Pure. */
export function aiWouldFillMore(stamp: ResearchStamp, stillEmpty: readonly string[]): boolean {
  return stamp.read_by === "code" && (stamp.missed ?? []).some((n) => stillEmpty.includes(n));
}

export interface ProductFactsState {
  /** A look-up was started for it just now. */
  looking: boolean;
  /** Connecting an AI would fill more of its fields. */
  connect_ai: boolean;
}

/** An item was opened: ask about what is still empty (unless the caller knows
 *  it was asked), and say whether an AI would have read more. */
export async function openedForFacts(orgId: string, itemId: string, userId: string | null, mayConnect: boolean, ask = true): Promise<ProductFactsState> {
  const nothing = { looking: false, connect_ai: false };
  const db = await dbFor(orgId);
  const row = await readRow(db, itemId);
  const table = row ? await tableOfRow(orgId, row) : null;
  const held = row && table ? await heldValues(orgId, row) : null;
  if (!row || !table || !held) return nothing;
  const wanted = researchable(table.fields, held.values).filter((f) => !held.persons.has(f.name));
  if (!wanted.length) return nothing;
  const more = mayConnect && aiWouldFillMore(researchStampOf(row.suggested_metadata), wanted.map((f) => f.name)) && !(await aiAnswers(orgId, userId));
  const old = !!filedRecord(row);
  return { looking: ask && startResearch({ orgId, itemId, userId, ...(old ? { offer: true } : {}) }), connect_ai: more };
}

/** The scan a record was made from, newest first. */
export async function scanOfRecord(orgId: string, recordId: string): Promise<string | null> {
  const db = await dbFor(orgId);
  const row = await db.selectFrom("core_scan_inbox_items").select("id").where("target_entity_id", "=", recordId).orderBy("created_at", "desc").limit(1).executeTakeFirst();
  return row?.id ?? null;
}

/** Keep the researched values a match put back from the store, so a later
 *  change to one is known as a correction. */
export const researchedPatch = (meta: unknown, now: Researched): Record<string, unknown> => (Object.keys(now).length ? { [RESEARCHED_KEY]: { ...researchedOf(meta), ...now } } : {});
