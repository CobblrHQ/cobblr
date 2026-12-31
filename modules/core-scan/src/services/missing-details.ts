// What Cobblr can fill in on records already filed.
//
// A bottle filed last month kept its empty Region and Alcohol; the product has
// been looked up since. This compares a workspace's OWN records with what is
// known of their products, keeps each value that would fit an empty field as an
// offer, and fills nothing until a person says so.
//
// One workspace never learns that another scanned the thing: the check starts
// from this workspace's records (a list walked every few hours, a record
// opened, an answer to its own look-up), reads the instance's product facts by
// code, and says only the site a value came from.
//
// A field a person typed in, or cleared, is never offered. "Not now" is kept
// for the value it was said to: another value later is another offer.

import { sql, type Kysely, type Selectable } from "kysely";
import { platform, type ResolvedEntity } from "@cobblr/platform-contract";
import { SYSTEM_VIEWER } from "@cobblr/platform-contract/entity-resolvers";
import { pickedOf, type ListMissingDetails, type MissingDetail, type MissingDetailsReview, type PickedDetail, type RecordMissingDetails } from "@cobblr/platform-contract/missing-details";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { itemNounFor } from "@cobblr/platform-contract/plural";
import type { CoreScanDB, CoreScanMissingDetailsTable } from "../db.js";
import { emptyRecord, fillRecord, heldOf, type FilledField, type WebValue } from "./product-fill.js";
import { isMiss, MISS_LIFETIME_MS, productFactKey, readManyProductFacts, writtenCodes, type ProductFactEntry } from "./product-facts-store.js";
import { researchable, type ResearchField } from "./product-research.js";
import { aiAnswers, fieldsOfKinds, filedRecord, fits, nameMayBeSearched, openedForFacts, researchOn, researchStampOf, ROW, scanOfRecord, webOf, whenAnswered, type ProductAnswered, type ProductFactsState, type ScanItemRow } from "./research-pass.js";
import { scanTargetsForOrg } from "./scan-target.js";

type Db = Kysely<CoreScanDB>;
type OfferRow = Selectable<CoreScanMissingDetailsTable>;

const dbFor = async (orgId: string) => (await platform().tenants.getDb(orgId)) as unknown as Db;
const sameValue = (a: unknown, b: unknown) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
const pages = <T>(xs: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(xs.length / size) }, (_, i) => xs.slice(i * size, (i + 1) * size));

/** Records one run may fill, and one review shows: each has a History line to
 *  write, and a longer list is not read anyway. */
export const MAX_RECORDS = 200;
/** Records of one list a check reads. */
const LIST_CAP = 50_000;
/** Look-ups a workspace may have waiting: more than a week of its share. */
const MAX_LOOKUPS = 1000;

/** A list a bundle made: its records mean the same product fields everywhere. */
export interface CheckedList {
  kind: string;
  bundle: string;
  fields: ResearchField[];
}

/** The workspace's lists whose products can be known: made by a bundle, with a
 *  field about the product. */
export async function checkedLists(orgId: string, only?: readonly string[]): Promise<CheckedList[]> {
  const [targets, madeBy] = await Promise.all([scanTargetsForOrg(orgId), platform().instances.madeBy(orgId)]);
  const lists = targets.flatMap((t) => {
    const bundle = t.instance ? madeBy.get(t.instance)?.[0] : undefined;
    return bundle && (!only || only.includes(t.kind)) ? [{ kind: t.kind, bundle }] : [];
  });
  const fields = await fieldsOfKinds(orgId, lists.map((l) => l.kind));
  return lists.map((l) => ({ ...l, fields: fields.get(l.kind) ?? [] })).filter((l) => researchable(l.fields, {}).length > 0);
}

// ── the check ────────────────────────────────────────────────────────────

interface Checked {
  id: string;
  key: string | null;
  /** Empty fields about the product that no person has touched. */
  open: ResearchField[];
}

export interface CheckResult {
  /** Records with an empty product field: something may still come for them. */
  open: number;
  offered: number;
  /** Records with a field nobody has been asked about. */
  unanswered: number;
  /** Records with a field a page was found for and only code has read. */
  readByCode: number;
}

const ofThisWorkspace = (r: ResolvedEntity) => !r.retired && !(r.fields as Record<string, unknown> | undefined)?._source_workspace_slug;

/** The code each record was scanned with, for the ones that do not carry it
 *  themselves: one read for all of them. */
async function scannedCodes(db: Db, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const page of pages(ids, 1000)) {
    const rows = await db
      .selectFrom("core_scan_inbox_items")
      .select(["target_entity_id", "barcode_text"])
      .where("target_entity_id", "in", page)
      .where("barcode_text", "is not", null)
      .orderBy("created_at", "asc")
      .execute();
    for (const r of rows) if (productFactKey(r.barcode_text)) out.set(r.target_entity_id!, r.barcode_text!);
  }
  return out;
}

/** Whether this workspace's own look-up has answered the field already: the
 *  value is on offer, or was turned down not long ago. An answer in no shared
 *  store is known only from here, and is not searched for again. */
const answeredHere = (row: OfferRow | undefined, now: number): boolean =>
  !!row && (row.value !== null || (row.code === null && row.turned_down.length > 0 && now - new Date(row.updated_at).getTime() < MISS_LIFETIME_MS));

/** Compare these records of one list with what is known of their products, and
 *  keep the offers that follow. `whole` says these are all the list's records,
 *  so an offer for any other is dropped. */
export async function checkRecords(orgId: string, list: CheckedList, records: readonly ResolvedEntity[], opts: { now?: number; whole?: boolean; lookups?: boolean } = {}): Promise<CheckResult> {
  const now = opts.now ?? Date.now();
  const db = await dbFor(orgId);
  const mine = records.filter(ofThisWorkspace);
  const ids = mine.map((r) => r.id);

  const existing = new Map<string, Map<string, OfferRow>>();
  const rows: OfferRow[] = [];
  if (opts.whole) rows.push(...(await db.selectFrom("core_scan_missing_details").selectAll().where("entity_kind", "=", list.kind).execute()));
  else for (const page of pages(ids, 1000)) rows.push(...(await db.selectFrom("core_scan_missing_details").selectAll().where("entity_id", "in", page).execute()));
  for (const r of rows) existing.set(r.entity_id, (existing.get(r.entity_id) ?? new Map<string, OfferRow>()).set(r.field, r));

  const held = mine.map((r) => ({ id: r.id, ...heldOf(r) }));
  const carried = (values: Record<string, unknown>) => (typeof values.barcode === "string" || typeof values.barcode === "number" ? productFactKey(String(values.barcode)) : null);
  const withOpen = held
    .map((h) => ({ id: h.id, key: carried(h.values), open: researchable(list.fields, h.values).filter((f) => !h.persons.has(f.name)) }))
    .filter((c) => c.open.length > 0);
  const codes = await scannedCodes(db, withOpen.filter((c) => !c.key).map((c) => c.id));
  const checked: Checked[] = withOpen.map((c) => ({ ...c, key: c.key ?? productFactKey(codes.get(c.id)) }));
  const facts = await readManyProductFacts([...new Set(checked.flatMap((c) => (c.key ? [c.key] : [])))], list.bundle, now);

  const offers: Array<{ id: string; field: string; code: string } & WebValue> = [];
  const fresh: typeof offers = [];
  const emptied: OfferRow[] = [];
  const unanswered: Checked[] = [];
  let readByCode = 0;
  const byId = new Map(checked.map((c) => [c.id, c]));
  for (const c of checked) {
    const known: Record<string, ProductFactEntry> = (c.key ? facts.get(c.key) : undefined) ?? {};
    const was = existing.get(c.id);
    const unasked: ResearchField[] = [];
    for (const f of c.open) {
      const row = was?.get(f.name);
      if (row?.hands_off) continue;
      const e = known[f.name];
      if (!e || isMiss(e)) {
        if (!e && !answeredHere(row, now)) unasked.push(f);
        continue;
      }
      if (!fits(f, e.value)) continue;
      const offer = { id: c.id, field: f.name, code: c.key!, value: e.value, web: webOf(e) };
      if (!row) fresh.push(offer);
      else if ((row.turned_down ?? []).some((v) => sameValue(v, e.value))) {
        if (row.value !== null) emptied.push(row);
      } else if (row.value === null || !sameValue(row.value, e.value)) offers.push(offer);
    }
    if (c.open.some((f) => ((e) => e && isMiss(e) && e.read_by === "code")(known[f.name]))) readByCode++;
    if (unasked.length) unanswered.push({ ...c, open: unasked });
  }

  // A field no longer empty, a value no longer believed, a record gone.
  // A record not in a whole list may only be archived: an answer a person gave
  // about it is kept.
  const isMine = new Set(ids);
  for (const [id, fields] of existing) {
    const c = byId.get(id);
    for (const row of fields.values()) {
      if (row.value === null) continue;
      if (!isMine.has(id)) {
        if (opts.whole) emptied.push(row);
        continue;
      }
      const open = c?.open.some((f) => f.name === row.field);
      const e = c?.key ? facts.get(c.key)?.[row.field] : undefined;
      if (!open || (row.code !== null && (!e || isMiss(e)))) emptied.push(row);
    }
  }

  // A field somebody cleared by hand looks like any other empty one: the
  // record's History knows. Asked only of fields never offered before.
  const cleared = fresh.length ? await peopleEmptied(orgId, list.kind, [...new Set(fresh.map((o) => o.id))]) : new Map<string, Set<string>>();
  const handsOff = fresh.filter((o) => cleared.get(o.id)?.has(o.field));
  offers.push(...fresh.filter((o) => !cleared.get(o.id)?.has(o.field)));

  for (const row of emptied) await withdraw(db, row);
  await keepOffers(db, list.kind, offers);
  for (const page of pages(handsOff, 500)) {
    await db
      .insertInto("core_scan_missing_details")
      .values(page.map((o) => ({ entity_id: o.id, field: o.field, entity_kind: list.kind, value: null, web: null, code: null, hands_off: true })))
      .onConflict((oc) => oc.columns(["entity_id", "field"]).doUpdateSet({ hands_off: true, value: null, web: null, updated_at: new Date() }))
      .execute();
  }
  if (opts.lookups !== false) await queueLookups(db, list.kind, unanswered, now);
  return { open: checked.length, offered: offers.length, unanswered: unanswered.length, readByCode };
}

/** The fields people emptied on these records, as their History has them. */
async function peopleEmptied(orgId: string, kind: string, ids: readonly string[]): Promise<Map<string, Set<string>>> {
  const [module, entityType] = (await platform().entities.resolveKind(orgId, kind)).base.split(":");
  return platform().activity.fieldsPeopleEmptied(orgId, { module: module!, entityType: entityType ?? "item", ids });
}

/** Nothing to offer for this field now. What a person said about it stays. */
async function withdraw(db: Db, row: Pick<OfferRow, "entity_id" | "field" | "turned_down">): Promise<void> {
  if ((row.turned_down ?? []).length) {
    await db.updateTable("core_scan_missing_details").set({ value: null, web: null, updated_at: new Date() }).where("entity_id", "=", row.entity_id).where("field", "=", row.field).execute();
    return;
  }
  await db.deleteFrom("core_scan_missing_details").where("entity_id", "=", row.entity_id).where("field", "=", row.field).where("hands_off", "=", false).execute();
}

async function keepOffers(db: Db, kind: string, offers: ReadonlyArray<{ id: string; field: string; code: string | null } & WebValue>): Promise<void> {
  for (const page of pages(offers, 500)) {
    await db
      .insertInto("core_scan_missing_details")
      .values(page.map((o) => ({ entity_id: o.id, field: o.field, entity_kind: kind, value: JSON.stringify(o.value) as never, web: JSON.stringify(o.web) as never, code: o.code })))
      .onConflict((oc) =>
        oc
          .columns(["entity_id", "field"])
          .doUpdateSet((eb) => ({ entity_kind: eb.ref("excluded.entity_kind"), value: eb.ref("excluded.value"), web: eb.ref("excluded.web"), code: eb.ref("excluded.code"), updated_at: new Date() }))
          // "Not now" said while the check was reading stands.
          .where(sql<boolean>`not core_scan_missing_details.hands_off and not core_scan_missing_details.turned_down @> jsonb_build_array(excluded.value)`),
      )
      .execute();
  }
}

/** Records nobody has answered yet and whose name may be sent to a search
 *  engine, kept to be looked up after the day's scans. */
async function queueLookups(db: Db, kind: string, unanswered: readonly Checked[], now: number): Promise<void> {
  if (!unanswered.length || !researchOn()) return;
  const room = MAX_LOOKUPS - Number((await db.selectFrom("core_scan_missing_lookups").select((eb) => eb.fn.countAll<string>().as("n")).executeTakeFirst())?.n ?? 0);
  if (room <= 0) return;
  const queue: Array<{ entity_id: string; entity_kind: string; item_id: string }> = [];
  for (const page of pages(unanswered, 200)) {
    const scans = (await db
      .selectFrom("core_scan_inbox_items")
      .select(ROW)
      .where("target_entity_id", "in", page.map((c) => c.id))
      .orderBy("created_at", "desc")
      .execute()) as ScanItemRow[];
    const newest = new Map<string, ScanItemRow>();
    for (const s of scans) if (!newest.has(s.target_entity_id!)) newest.set(s.target_entity_id!, s);
    for (const c of page) {
      const scan = newest.get(c.id);
      if (!scan || filedRecord(scan)?.kind !== kind || !nameMayBeSearched(scan)) continue;
      // The scan itself keeps that it was asked and answered: an item with no
      // code is in no store, and neither is a field only this list has.
      const stamp = researchStampOf(scan.suggested_metadata);
      if (stamp.missed && now - Date.parse(stamp.asked_at ?? "") < MISS_LIFETIME_MS) continue;
      queue.push({ entity_id: c.id, entity_kind: kind, item_id: scan.id });
    }
    if (queue.length >= room) break;
  }
  for (const page of pages(queue.slice(0, room), 500)) {
    await db.insertInto("core_scan_missing_lookups").values(page.map((q) => ({ ...q, due_at: new Date(now) }))).onConflict((oc) => oc.column("entity_id").doNothing()).execute();
  }
}

/** Every list of the workspace. Returns whether any record still has an empty
 *  product field, so a workspace with none is left alone. */
export async function checkWorkspace(orgId: string, now = Date.now()): Promise<CheckResult> {
  const total: CheckResult = { open: 0, offered: 0, unanswered: 0, readByCode: 0 };
  const lists = await checkedLists(orgId);
  for (const list of lists) {
    // SYSTEM-READ: what is empty is asked of the record itself; what a person is shown is narrowed to them later.
    const all = await platform().entities.listAll(orgId, list.kind, {}, SYSTEM_VIEWER, { cap: LIST_CAP });
    const r = await checkRecords(orgId, list, all.items, { now, whole: all.complete });
    total.open += r.open;
    total.offered += r.offered;
    total.unanswered += r.unanswered;
    total.readByCode += r.readByCode;
  }
  return total;
}

/** One record, as it is now. */
export async function checkRecord(orgId: string, kind: string, id: string, opts: { lookups?: boolean } = {}): Promise<CheckResult | null> {
  const list = (await checkedLists(orgId, [kind]))[0];
  // SYSTEM-READ: a field hidden from the person asking is not an empty one.
  const rec = list ? await platform().entities.lookup(orgId, kind, id, SYSTEM_VIEWER) : null;
  return list && rec ? checkRecords(orgId, list, [rec], opts) : null;
}

/** A look-up this workspace ran was answered: its own other records of the
 *  product, and the one it was asked for. */
export async function offerAnswer(a: ProductAnswered): Promise<void> {
  if (a.key) await offerByCode(a.orgId, a.key);
  if (a.record) await offerHere(a.orgId, a.record, a.facts);
}

async function offerByCode(orgId: string, key: string): Promise<void> {
  const db = await dbFor(orgId);
  const scans = (await db
    .selectFrom("core_scan_inbox_items")
    .select(["id", "status", "target_entity_id", "target_kind", "suggested_metadata"])
    .where("barcode_text", "in", writtenCodes(key))
    .where("target_entity_id", "is not", null)
    .limit(MAX_RECORDS)
    .execute()) as Array<Pick<ScanItemRow, "id" | "status" | "target_entity_id" | "target_kind" | "suggested_metadata">>;
  const refs = new Map(scans.flatMap((s) => filedRecord(s) ?? []).map((r) => [r.id, r]));
  if (!refs.size) return;
  const lists = await checkedLists(orgId, [...new Set([...refs.values()].map((r) => r.kind))]);
  for (const list of lists) {
    // SYSTEM-READ: nobody is asking; a hidden field is not an empty one.
    const records = await platform().entities.lookupMany(orgId, [...refs.values()].filter((r) => r.kind === list.kind), SYSTEM_VIEWER);
    await checkRecords(orgId, list, records, { lookups: false });
  }
}

/** Known of this one record only: an item looked up by its name, or a field no
 *  other workspace has. */
async function offerHere(orgId: string, record: { kind: string; id: string }, facts: Readonly<Record<string, WebValue>>): Promise<void> {
  const fields = (await fieldsOfKinds(orgId, [record.kind])).get(record.kind) ?? [];
  // SYSTEM-READ: nobody is asking; a hidden field is not an empty one.
  const rec = await platform().entities.lookup(orgId, record.kind, record.id, SYSTEM_VIEWER);
  if (!rec || !ofThisWorkspace(rec)) return;
  const h = heldOf(rec);
  const cleared = (await peopleEmptied(orgId, record.kind, [record.id])).get(record.id);
  const db = await dbFor(orgId);
  const offered = new Set((await db.selectFrom("core_scan_missing_details").select("field").where("entity_id", "=", record.id).where("value", "is not", null).execute()).map((r) => r.field));
  const open = researchable(fields, h.values).filter((f) => !offered.has(f.name) && !h.persons.has(f.name) && !cleared?.has(f.name) && facts[f.name] && fits(f, facts[f.name]!.value));
  await keepOffers(db, record.kind, open.map((f) => ({ id: record.id, field: f.name, code: null, value: facts[f.name]!.value, web: facts[f.name]!.web })));
}

let listening = false;
export function offerWhatIsAnswered(): void {
  if (listening) return;
  listening = true;
  whenAnswered(offerAnswer);
}

// ── who may see and fill ─────────────────────────────────────────────────

export interface Person {
  orgId: string;
  userId: string;
  role: string | null;
}

/** The fields of a list this person may not be offered, or null when they may
 *  not change its records at all: a member's right to change the record itself,
 *  the same one its page asks for. */
async function hiddenFor(who: Person, kind: string): Promise<Set<string> | null> {
  if (!roleSatisfies(who.role, ["owner", "admin", "member"])) return null;
  const { base } = await platform().entities.resolveKind(who.orgId, kind);
  const capability = platform().entities.updaterFor(base)?.capability;
  if (capability && !(await platform().auth.userHasCapability({ orgId: who.orgId, userId: who.userId, role: who.role!, actionId: capability }))) return null;
  return platform().entities.hiddenFields(who.orgId, kind, { userId: who.userId, role: who.role! });
}

async function visible(who: Person, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const hidden = await platform().recordAccess.hiddenFrom(who.orgId, who.userId, ids);
  return new Set(ids.filter((id) => !hidden.has(id)));
}

// ── what is offered ──────────────────────────────────────────────────────

/** What one thing in a list is called: "bottle". */
export async function nounOf(orgId: string, kind: string): Promise<string> {
  const { instance } = await platform().entities.resolveKind(orgId, kind);
  const said = instance ? (await platform().instances.configOf(orgId, instance))?.item_noun : null;
  return itemNounFor({ itemNoun: typeof said === "string" ? said : null, entityKind: kind });
}

/** What can be filled in, by list: counted in one question for a list of any
 *  length. */
export async function offeredLists(who: Person, kind?: string): Promise<ListMissingDetails[]> {
  const db = await dbFor(who.orgId);
  const kinds = kind
    ? [kind]
    : (await db.selectFrom("core_scan_missing_details").select("entity_kind").distinct().where("value", "is not", null).execute()).map((r) => r.entity_kind);
  const out: ListMissingDetails[] = [];
  for (const k of kinds) {
    const rows = await db
      .selectFrom("core_scan_missing_details")
      .select(["entity_id", sql<string[]>`array_agg(field)`.as("fields")])
      .where("entity_kind", "=", k)
      .where("value", "is not", null)
      .groupBy("entity_id")
      .execute();
    if (!rows.length) continue;
    const hidden = await hiddenFor(who, k);
    if (!hidden) continue;
    const seen = await visible(who, rows.map((r) => r.entity_id));
    const counts = rows.filter((r) => seen.has(r.entity_id)).map((r) => r.fields.filter((f) => !hidden.has(f)).length).filter((n) => n > 0);
    if (!counts.length) continue;
    const waiting = researchOn() ? Number((await db.selectFrom("core_scan_missing_lookups").select((eb) => eb.fn.countAll<string>().as("n")).where("entity_kind", "=", k).executeTakeFirst())?.n ?? 0) : 0;
    out.push({ kind: k, noun: await nounOf(who.orgId, k), records: counts.length, details: counts.reduce((n, c) => n + c, 0), looking_up: waiting });
  }
  return out;
}

/** The offers themselves, one entry per record, as the record stands now. */
export async function reviewOffers(who: Person, of: { kind?: string; recordIds?: readonly string[] }): Promise<MissingDetailsReview> {
  const db = await dbFor(who.orgId);
  let q = db.selectFrom("core_scan_missing_details").select(["entity_id", "entity_kind"]).distinct().where("value", "is not", null);
  if (of.kind) q = q.where("entity_kind", "=", of.kind);
  if (of.recordIds) {
    if (!of.recordIds.length) return { records: [], more: 0 };
    q = q.where("entity_id", "in", [...of.recordIds]);
  }
  const named = await q.orderBy("entity_kind").orderBy("entity_id").execute();
  const hidden = new Map<string, Set<string> | null>();
  for (const k of new Set(named.map((r) => r.entity_kind))) hidden.set(k, await hiddenFor(who, k));
  const seen = await visible(who, named.map((r) => r.entity_id));
  const allowed = named.filter((r) => hidden.get(r.entity_kind) && seen.has(r.entity_id));
  const page = allowed.slice(0, MAX_RECORDS);
  if (!page.length) return { records: [], more: 0 };

  const offers = await db.selectFrom("core_scan_missing_details").selectAll().where("entity_id", "in", page.map((r) => r.entity_id)).where("value", "is not", null).orderBy("field").execute();
  const [fields, found] = await Promise.all([
    fieldsOfKinds(who.orgId, [...new Set(page.map((r) => r.entity_kind))]),
    // SYSTEM-READ: decides what is empty; the person's hidden fields and records are left out here.
    platform().entities.lookupMany(who.orgId, page.map((r) => ({ kind: r.entity_kind, id: r.entity_id })), SYSTEM_VIEWER),
  ]);
  const byId = new Map(found.map((r) => [r.id, r]));
  const records: RecordMissingDetails[] = [];
  for (const { entity_id, entity_kind } of page) {
    const rec = byId.get(entity_id);
    if (!rec || !ofThisWorkspace(rec)) continue;
    const h = heldOf(rec);
    const open = researchable(fields.get(entity_kind) ?? [], h.values).filter((f) => !h.persons.has(f.name) && !hidden.get(entity_kind)!.has(f.name));
    const details = open.flatMap((f): MissingDetail[] => {
      const o = offers.find((x) => x.entity_id === entity_id && x.field === f.name);
      return o?.web && o.value !== null ? [{ field: f.name, label: f.label, unit: f.unit ?? null, value: o.value, web: o.web }] : [];
    });
    if (details.length) records.push({ id: entity_id, kind: entity_kind, title: rec.title, url: rec.detailUrl ?? null, details });
  }
  records.sort((a, b) => a.title.localeCompare(b.title));
  return { records, more: allowed.length - page.length };
}

// ── a person's answer ────────────────────────────────────────────────────

export interface FilledRecord {
  kind: string;
  id: string;
  title: string;
  fields: Array<FilledField & { code: string | null }>;
}

/** The offers a person ticked, or every one. A value that is no longer the one
 *  offered is not what they saw, so it is left alone. */
function chosen(review: MissingDetailsReview, picks: readonly PickedDetail[] | null): RecordMissingDetails[] {
  if (!picks) return review.records;
  const picked = pickedOf(picks);
  return review.records
    .map((r) => ({ ...r, details: r.details.filter((d) => picked(r.id, d.field) !== undefined && sameValue(picked(r.id, d.field), d.value)) }))
    .filter((r) => r.details.length > 0);
}

/** Fill the chosen values, or every one offered. */
export async function fillOffers(who: Person, of: { kind?: string; recordIds?: readonly string[] }, picks: readonly PickedDetail[] | null): Promise<{ filled: FilledRecord[]; asked: number; more: number }> {
  const review = await reviewOffers(who, picks ? { ...of, recordIds: [...new Set(picks.map((p) => p.record_id))] } : of);
  const take = chosen(review, picks);
  const db = await dbFor(who.orgId);
  const filled: FilledRecord[] = [];
  const fields = await fieldsOfKinds(who.orgId, [...new Set(take.map((r) => r.kind))]);
  for (const r of take) {
    const { base } = await platform().entities.resolveKind(who.orgId, r.kind);
    const rows = await db.selectFrom("core_scan_missing_details").select(["field", "code"]).where("entity_id", "=", r.id).execute();
    const done = await fillRecord({
      orgId: who.orgId,
      record: { kind: r.kind, id: r.id, base },
      fields: fields.get(r.kind) ?? [],
      facts: Object.fromEntries(r.details.map((d) => [d.field, { value: d.value, web: d.web }])),
      itemId: await scanOfRecord(who.orgId, r.id),
      userId: who.userId,
    });
    if (!done.length) continue;
    await db.deleteFrom("core_scan_missing_details").where("entity_id", "=", r.id).where("field", "in", done.map((f) => f.name)).execute();
    filled.push({ kind: r.kind, id: r.id, title: r.title, fields: done.map((f) => ({ ...f, code: rows.find((x) => x.field === f.name)?.code ?? null })) });
  }
  return { filled, asked: picks ? picks.length : take.reduce((n, r) => n + r.details.length, 0), more: review.more };
}

/** Put back what a run filled, and offer it again. */
export async function unfillOffers(who: Person, filled: readonly FilledRecord[]): Promise<{ emptied: number; kept: number }> {
  let emptied = 0;
  let kept = 0;
  const db = await dbFor(who.orgId);
  const seen = await visible(who, filled.map((r) => r.id));
  for (const r of filled) {
    const hidden = seen.has(r.id) ? await hiddenFor(who, r.kind) : null;
    const { base } = await platform().entities.resolveKind(who.orgId, r.kind);
    const back = hidden
      ? await emptyRecord({ orgId: who.orgId, record: { kind: r.kind, id: r.id, base }, fields: (await fieldsOfKinds(who.orgId, [r.kind])).get(r.kind) ?? [], filled: r.fields, userId: who.userId })
      : [];
    emptied += back.length;
    kept += r.fields.length - back.length;
    const codes = new Map(r.fields.map((f) => [f.name, f.code]));
    await keepOffers(db, r.kind, back.map((f) => ({ id: r.id, field: f.name, code: codes.get(f.name) ?? null, value: f.value, web: f.web })));
  }
  return { emptied, kept };
}

export interface LeftRecord {
  kind: string;
  id: string;
  fields: Array<{ name: string; value: string | number }>;
}

/** "Not now": these values are not offered again. */
export async function leaveOffers(who: Person, of: { kind?: string; recordIds?: readonly string[] }, picks: readonly PickedDetail[] | null): Promise<{ left: LeftRecord[]; more: number }> {
  const review = await reviewOffers(who, picks ? { ...of, recordIds: [...new Set(picks.map((p) => p.record_id))] } : of);
  const db = await dbFor(who.orgId);
  const left: LeftRecord[] = [];
  for (const r of chosen(review, picks)) {
    const fields: LeftRecord["fields"] = [];
    for (const d of r.details) {
      const row = await db
        .updateTable("core_scan_missing_details")
        .set({ turned_down: sql`turned_down || jsonb_build_array(value)` as never, value: null, updated_at: new Date() })
        .where("entity_id", "=", r.id)
        .where("field", "=", d.field)
        .where(sql<boolean>`value = ${JSON.stringify(d.value)}::jsonb`)
        .returning("field")
        .executeTakeFirst();
      if (row) fields.push({ name: d.field, value: d.value });
    }
    if (fields.length) left.push({ kind: r.kind, id: r.id, fields });
  }
  return { left, more: review.more };
}

/** Undo of "Not now": the values are offered again. */
export async function offerAgain(who: Person, left: readonly LeftRecord[]): Promise<number> {
  const db = await dbFor(who.orgId);
  const seen = await visible(who, left.map((r) => r.id));
  let n = 0;
  for (const r of left) {
    if (!seen.has(r.id) || !(await hiddenFor(who, r.kind))) continue;
    for (const f of r.fields) {
      const said = sql`${JSON.stringify(f.value)}::jsonb`;
      const got = await db
        .updateTable("core_scan_missing_details")
        .set({
          turned_down: sql`coalesce((select jsonb_agg(v) from jsonb_array_elements(turned_down) v where v <> ${said}), '[]'::jsonb)` as never,
          // The site beside it is the last value's: any other value waits for
          // the next check, and one offered meanwhile stays.
          value: sql`case when value is null and web is not null and turned_down -> -1 = ${said} then ${said} else value end` as never,
          updated_at: new Date(),
        })
        .where("entity_id", "=", r.id)
        .where("field", "=", f.name)
        .where("hands_off", "=", false)
        .executeTakeFirst();
      n += Number(got.numUpdatedRows ?? 0);
    }
  }
  return n;
}

// ── a record was opened, or saved ────────────────────────────────────────

export interface OpenedRecord extends ProductFactsState {
  offer: RecordMissingDetails | null;
}

/** A record's page was opened: what can be filled in on it, and a look-up of
 *  what nobody has answered. */
export async function openedRecord(who: Person, recordId: string, kind: string | null, mayConnect: boolean): Promise<OpenedRecord> {
  const itemId = await scanOfRecord(who.orgId, recordId);
  const db = await dbFor(who.orgId);
  const scan = itemId ? ((await db.selectFrom("core_scan_inbox_items").select(ROW).where("id", "=", itemId).executeTakeFirst()) as ScanItemRow | undefined) : undefined;
  const of = kind ?? (scan ? (filedRecord(scan)?.kind ?? null) : null);
  const nothing: OpenedRecord = { looking: false, connect_ai: false, offer: null };
  if (!of || !(await hiddenFor(who, of))) return nothing;
  const found = await checkRecord(who.orgId, of, recordId, { lookups: false });
  const ask = !found || found.unanswered > 0 || (found.readByCode > 0 && (await aiAnswers(who.orgId, who.userId)));
  const state = itemId ? await openedForFacts(who.orgId, itemId, who.userId, mayConnect, ask) : nothing;
  return { looking: state.looking, connect_ai: state.connect_ai, offer: (await reviewOffers(who, { recordIds: [recordId] })).records[0] ?? null };
}

/** A person changed a record something was offered on: what they typed is no
 *  longer missing. */
export async function recheckSaved(orgId: string, recordId: string): Promise<boolean> {
  const db = await dbFor(orgId);
  const row = await db.selectFrom("core_scan_missing_details").select("entity_kind").where("entity_id", "=", recordId).where("value", "is not", null).limit(1).executeTakeFirst();
  if (!row) return false;
  if (!(await checkRecord(orgId, row.entity_kind, recordId, { lookups: false }))) await dropFilled(db, orgId, { kind: row.entity_kind, id: recordId });
  return true;
}

/** The same for a list no bundle made, which no walk looks at: an offer for a
 *  field that is no longer empty goes. */
async function dropFilled(db: Db, orgId: string, record: { kind: string; id: string }): Promise<void> {
  // SYSTEM-READ: nobody is asking; a hidden field is not an empty one.
  const rec = await platform().entities.lookup(orgId, record.kind, record.id, SYSTEM_VIEWER);
  const h = rec ? heldOf(rec) : null;
  const fields = (await fieldsOfKinds(orgId, [record.kind])).get(record.kind) ?? [];
  const open = new Set(h ? researchable(fields, h.values).filter((f) => !h.persons.has(f.name)).map((f) => f.name) : []);
  const rows = await db.selectFrom("core_scan_missing_details").select(["entity_id", "field", "turned_down"]).where("entity_id", "=", record.id).where("value", "is not", null).execute();
  for (const r of rows) if (!open.has(r.field)) await withdraw(db, r);
}
