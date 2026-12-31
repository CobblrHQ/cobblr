// Put looked-up product values on a filed record, and take them off again.
//
// The one door for both ways in: a scan's answer that arrives after the filing
// lands by itself (research-pass.ts), and a person saying "Fill them" to what
// Cobblr can fill in (missing-details.ts). Either way only an empty field no
// person has touched takes a value, each value is stamped with its site, and
// the record's History says what was filled and where from.

import { sql, type Kysely } from "kysely";
import { platform, type ResolvedEntity } from "@cobblr/platform-contract";
import { FIELD_PROVENANCE_KEY, fieldProvenanceOf, type FieldProvenance, type FieldProvenanceMap } from "@cobblr/platform-contract/acquisition-source";
import { SYSTEM_VIEWER } from "@cobblr/platform-contract/entity-resolvers";
import { webFactOf, webFactStamp, type WebFactSource } from "@cobblr/platform-contract/web-fact";
import type { CoreScanDB } from "../db.js";
import { landedFills, sayFilled, writeKnownFill, type KnownFill } from "./fill-known.js";
import { mergeMetaMaps } from "./metadata.js";
import type { ResearchField } from "./product-research.js";

type Db = Kysely<CoreScanDB>;

/** The values research gave a scan's item, so a later correction is known as
 *  one. On the scan row's metadata. */
export const RESEARCHED_KEY = "researched";

export interface WebValue {
  value: string | number;
  web: WebFactSource;
}

/** What the listing on the scan says of itself, known only after the filing.
 *  It was looked up nowhere, so nothing is remembered of it on the scan. */
export interface ListingValue {
  value: string | number;
  stamp: FieldProvenance;
  from: string;
}
export type GivenValue = WebValue | ListingValue;
const webOf = (g: GivenValue): WebFactSource | null => ("web" in g ? g.web : null);
const stampOf = (g: GivenValue): FieldProvenance => ("web" in g ? webFactStamp(g.web) : g.stamp);
const sayFrom = (g: GivenValue): string => ("web" in g ? g.web.host : g.from);

/** One value put on a record: what an Undo needs to take it off again. */
export interface FilledField {
  name: string;
  value: string | number;
  /** The stamp the field carried before, put back with its emptiness. */
  prior: FieldProvenance | null;
}

export interface RecordRef {
  kind: string;
  id: string;
  /** The module's own kind behind it, which History files it under:
   *  "inventory:part" for a `wine:item`. */
  base: string;
}

export const blank = (v: unknown): boolean => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/** What a record holds, its own columns over its custom fields, and the fields
 *  a person has had their hands on (a value they cleared stays cleared). Pure. */
export function heldOf(rec: Pick<ResolvedEntity, "fields">): { values: Record<string, unknown>; persons: Set<string>; stamps: FieldProvenanceMap } {
  const f = (rec.fields ?? {}) as Record<string, unknown>;
  const metadata = (f.metadata && typeof f.metadata === "object" ? f.metadata : {}) as Record<string, unknown>;
  const stamps = fieldProvenanceOf(metadata);
  return { values: { ...metadata, ...f }, persons: personsOf(stamps), stamps };
}
export const personsOf = (stamps: FieldProvenanceMap): Set<string> => new Set(Object.entries(stamps).flatMap(([k, s]) => (s.by === "person" ? [k] : [])));

const refOf = (r: RecordRef) => {
  const [module, entityType] = r.base.split(":");
  return { module: module!, entityType: entityType ?? "item", entityId: r.id };
};

// SYSTEM-READ: a hidden field that holds a value must not be taken for an empty one and written over.
const read = (orgId: string, r: RecordRef) => platform().entities.lookup(orgId, r.kind, r.id, SYSTEM_VIEWER);

/** Fill a record's empty fields. Returns what really landed. */
export async function fillRecord(p: {
  orgId: string;
  record: RecordRef;
  fields: readonly ResearchField[];
  facts: Readonly<Record<string, GivenValue>>;
  /** The scan it was filed from, which remembers what was looked up. */
  itemId?: string | null;
  /** Who said to fill it; null when Cobblr did on its own. */
  userId?: string | null;
}): Promise<FilledField[]> {
  const { orgId, record } = p;
  const rec = await read(orgId, record);
  if (!rec) return [];
  const held = heldOf(rec);
  const byName = new Map(p.fields.map((f) => [f.name, f]));
  const fills: KnownFill[] = Object.entries(p.facts)
    .filter(([n]) => byName.has(n) && blank(held.values[n]) && !held.persons.has(n))
    .map(([n, fact]) => {
      const f = byName.get(n)!;
      return { name: n, label: f.label, native: false, value: fact.value, from: sayFrom(fact), fieldType: f.type, unit: f.unit ?? null };
    });
  const written = await writeKnownFill(orgId, record.kind, record.id, fills);
  if (!written?.length) return [];
  const landed = await landedFills(orgId, record.kind, record.id, written);
  if (!landed.length) return [];
  const after = await read(orgId, record);
  const stamps: FieldProvenanceMap = { ...(after ? heldOf(after).stamps : {}) };
  // A person who changed the value in this moment has stamped it theirs.
  for (const x of landed) if (stamps[x.name]?.by !== "person") stamps[x.name] = stampOf(p.facts[x.name]!);
  await platform().entities.mergeMetadata(orgId, record.kind, record.id, { [FIELD_PROVENANCE_KEY]: stamps });
  const lookedUp = Object.fromEntries(landed.flatMap((x) => {
    const web = webOf(p.facts[x.name]!);
    return web ? [[x.name, { value: p.facts[x.name]!.value, web, kind: record.kind }]] : [];
  }));
  if (p.itemId && Object.keys(lookedUp).length) {
    const db = (await platform().tenants.getDb(orgId)) as unknown as Db;
    await db
      .updateTable("core_scan_inbox_items")
      .set({ suggested_metadata: mergeMetaMaps({ [RESEARCHED_KEY]: lookedUp }) as never })
      .where("id", "=", p.itemId)
      .execute();
  }
  await explainFill(orgId, refOf(record), landed, p.userId ?? null);
  return landed.map((x) => ({ name: x.name, value: x.value, prior: held.stamps[x.name] ?? null }));
}

/** Empty what fillRecord filled, where the record still holds it and nobody
 *  has changed the field since. Returns what was emptied, each with the site
 *  its stamp named. */
export async function emptyRecord(p: {
  orgId: string;
  record: RecordRef;
  fields: readonly ResearchField[];
  filled: readonly FilledField[];
  userId?: string | null;
}): Promise<Array<{ name: string } & WebValue>> {
  const { orgId, record } = p;
  const rec = await read(orgId, record);
  if (!rec) return [];
  const before = heldOf(rec).stamps;
  const labels = new Map(p.fields.map((f) => [f.name, f.label]));
  // Only a value that still carries the site's stamp: a person's own is theirs,
  // even when it reads the same.
  const ours = p.filled.flatMap((f) => {
    const web = webFactOf(before[f.name]);
    return web ? [{ ...f, web }] : [];
  });
  const emptied = (await writeKnownFill(orgId, record.kind, record.id, ours.map((f) => ({ name: f.name, label: labels.get(f.name) ?? f.name, native: false, value: f.value, from: f.web.host })), true)) ?? [];
  if (!emptied.length) return [];
  const back = ours.filter((f) => emptied.some((e) => e.name === f.name));
  const after = await read(orgId, record);
  const stamps: FieldProvenanceMap = { ...(after ? heldOf(after).stamps : {}) };
  for (const f of back) {
    if (stamps[f.name]?.by === "person") continue;
    if (f.prior) stamps[f.name] = f.prior;
    else delete stamps[f.name];
  }
  await platform().entities.mergeMetadata(orgId, record.kind, record.id, { [FIELD_PROVENANCE_KEY]: stamps });
  // The scan no longer gave it: a field left empty is not a correction of the
  // site it came from.
  const names = back.map((f) => f.name);
  const db = (await platform().tenants.getDb(orgId)) as unknown as Db;
  await db
    .updateTable("core_scan_inbox_items")
    .set({ suggested_metadata: sql`jsonb_set(suggested_metadata, ${`{${RESEARCHED_KEY}}`}::text[], (suggested_metadata->'researched') - ${names}::text[])` as never })
    .where("target_entity_id", "=", record.id)
    .where(sql<boolean>`suggested_metadata->'researched' is not null`)
    .execute();
  await platform().activity.explain({
    orgId,
    ref: refOf(record),
    userId: p.userId ?? null,
    said: `Emptied ${emptied.map((f) => f.label).join(", ")} again.`,
    because: { rule: "Filling these details was undone. A value changed since is kept.", subject: "product-research" },
  });
  return back.map((f) => ({ name: f.name, value: f.value, web: f.web }));
}

/** Say on a record, or a scan still in the inbox, what was filled and from which site. */
export async function explainFill(orgId: string, ref: { module: string; entityType: string; entityId: string }, fills: readonly KnownFill[], userId: string | null = null): Promise<void> {
  await platform().activity.explain({
    orgId,
    ref,
    userId,
    said: `${sayFilled(fills)}.`,
    because: {
      rule: "These fields were empty and a web page about the product answers them, or the listing it was scanned with does. A value a person gave is never changed.",
      subject: "product-research",
      saw: { before: {}, after: Object.fromEntries(fills.map((x) => [x.name, x.value])) },
    },
  });
}
