// An assistant takes back a record it just made (#10085). Judged, then removed
// by the kind's own delete route as the person (so events, files, stock and
// Recently deleted behave as for their own delete), then judged again: what
// appeared in between puts the record back. take-back-rules.ts decides; this
// file only reads, and anything it cannot read refuses.

import { sql, type Kysely } from "kysely";
import { platform, type EntityRef } from "@cobblr/platform-contract";
import { apiFetch, selfOrigin } from "@cobblr/platform-contract/self-api";
import { testFaultHere, testPauseHere } from "@cobblr/platform-contract/test-faults";
import { likeEscape } from "@cobblr/platform-contract/text-search";
import { meta } from "../db/meta.js";
import { signSession } from "../auth/jwt.js";
import * as deleted from "./deleted-records.js";
import { getHistoryWriterFor, historyTableFor } from "./history-store.js";
import { baseKindOf } from "./entities.js";
import { SATELLITE_TABLES } from "./instance-move.js";
import { DOES_NOT_HOLD, HOLDS_A_RECORD, INTAKE_MS, MADE_BY_THE_SYSTEM, appearedMeanwhile, takeBackRefusal, wentWithIt, type Hanging, type HistoryLine } from "./take-back-rules.js";

type Db = Kysely<unknown>;
/** The rows made on their own with the record, by table, and its own picture files. */
type Brought = { rows: Map<string, Set<string>>; files: Set<string> };
interface Judged { title: string; lines: HistoryLine[]; stamp: number | null; hanging: Hanging; madeAt: number }

/** `sent`: the delete was asked for, so it is never said that nothing happened.
 *  ok means the record is gone from its list and sits in Recently deleted;
 *  `trouble` says what after that did not happen. */
export type TakenBack = { ok: true; kind: string; id: string; title: string; trouble?: string } | { ok: false; why: string; sent?: true };

/** The kind's own delete, as this person would press it. */
export interface TakeBackDoor { orgSlug: string; userId: string; path: string }

class Refused extends Error {}

const at = (v: unknown): number | null => (v == null ? null : Number.isNaN(new Date(v as string).getTime()) ? null : new Date(v as string).getTime());
const stampOf = (row: Record<string, unknown>): number | null => at(row.updated_at) ?? at(row.created_at);

async function linesOf(orgId: string, id: string): Promise<HistoryLine[]> {
  const rows = await meta
    .selectFrom("activity_log")
    .select(["action", "auth_method", "api_token_id", "occurred_at"])
    .where("org_id", "=", orgId)
    .where("entity_id", "=", id)
    // A reason written beside a change is nobody's edit.
    .where("action", "<>", "explained")
    .orderBy("occurred_at", "asc")
    .execute();
  return rows.map((r) => ({ action: r.action, auth_method: String(r.auth_method), api_token_id: r.api_token_id, at: at(r.occurred_at) ?? 0 }));
}

/** What Cobblr also made with the record: a scan item, its picture, its first purchase. */
async function broughtWith(orgId: string, ref: EntityRef, intake: { until: Date; tokenId: string | null }): Promise<Brought> {
  const out: Brought = { rows: new Map(), files: new Set() };
  for (const p of deleted.participantsOf()) {
    const b = await p.broughtWith?.(orgId, ref, intake);
    for (const r of b?.rows ?? []) out.rows.set(r.table, new Set([...(out.rows.get(r.table) ?? []), ...r.ids]));
    for (const f of b?.files ?? []) out.files.add(f);
  }
  return out;
}

/** Links, placements, files and tags on the record, as each store tells it. */
async function hangingOn(orgId: string, ref: EntityRef): Promise<Hanging> {
  testFaultHere("platform.take-back-links", orgId);
  const out: Hanging = {};
  for (const [name, p] of deleted.participantEntries()) {
    // A participant with nothing to keep may answer with nothing at all.
    const rows = ((await p.snapshot(orgId, ref)) ?? []) as unknown[];
    const keyed = rows as Array<{ id?: unknown; entity_id?: unknown }>;
    out[name] = keyed.map((r) => JSON.stringify(r.id ?? r.entity_id ?? r));
  }
  // Kept outside the workspace's own database, and leaving no mark on the record.
  const meant = [
    ...SATELLITE_TABLES.filter((t) => t.db === "meta" && !DOES_NOT_HOLD[t.table]),
    ...Object.entries(HOLDS_A_RECORD).flatMap(([table, h]) => (h.idCol ? [{ table, idCol: h.idCol }] : [])),
  ];
  for (const { table, idCol } of meant) {
    const store = HOLDS_A_RECORD[table]?.store ?? table;
    const rows = await sql<{ id: string }>`select id::text as id from ${sql.table(table)} where org_id = ${orgId} and ${sql.ref(idCol)}::text = ${ref.id}`.execute(meta);
    out[store] = [...(out[store] ?? []), ...rows.rows.map((r) => r.id)];
  }
  const shared = await sql<{ id: string }>`
    select id::text as id from share_offers where source->>'org_id' = ${orgId} and source->>'id' = ${ref.id}
    union all select link_id::text from share_mirror_state where entity_id = ${ref.id}`.execute(meta);
  out.shares = [...(out.shares ?? []), ...shared.rows.map((r) => r.id)];
  return out;
}

/** What goes with the record or points at it. `inside` are records of their
 *  own that sit in it, by name; `other` is everything else, by table. */
interface Held { inside: string[]; other: string[] }

/** The tables that hold records somebody can open and delete. */
async function recordTables(orgId: string): Promise<Set<string>> {
  const kinds = await platform().entities.listKindsForOrg(orgId);
  const tables = await Promise.all(kinds.map((k) => historyTableFor(orgId, k.id)));
  return new Set(tables.filter((t): t is string => !!t));
}

/** Tables asked about in one statement. */
const TABLES_AT_ONCE = 40;

/** The tables with a row naming the id, asked many at a time: one question a
 *  column was thousands of round trips for one delete (round 745, 2026-12-29). */
export async function tablesNaming(db: Db, columns: ReadonlyArray<{ t: string; c: string }>, needle: string): Promise<Set<string>> {
  const byTable = new Map<string, string[]>();
  for (const { t, c } of columns) byTable.set(t, [...(byTable.get(t) ?? []), c]);
  const tables = [...byTable];
  const out = new Set<string>();
  for (let i = 0; i < tables.length; i += TABLES_AT_ONCE) {
    const asked = tables.slice(i, i + TABLES_AT_ONCE).map(([t, cs]) =>
      sql`select ${t}::text as t where exists (select 1 from ${sql.table(t)} where ${sql.join(cs.map((c) => sql`${sql.ref(c)}::text like ${needle}`), sql` or `)})`);
    for (const r of (await sql<{ t: string }>`${sql.join(asked, sql` union all `)}`.execute(db)).rows) out.add(r.t);
  }
  return out;
}

/** Every table in the workspace that holds the id anywhere: a child, a comment,
 *  a file, a stock move, a job. A new module's table is read the day it lands,
 *  because the columns are asked of the database. */
async function holders(orgId: string, db: Db, table: string, id: string, brought: Brought, madeAt: number): Promise<Held> {
  const made = { id, until: madeAt + INTAKE_MS };
  const columns = (
    await sql<{ t: string; c: string }>`
      select c.table_name as t, c.column_name as c from information_schema.columns c
        join information_schema.tables x on x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE'
       where c.table_schema = current_schema() and c.data_type in ('uuid', 'text', 'character varying', 'json', 'jsonb', 'ARRAY')`.execute(db)
  ).rows;
  // The columns whose rows the database deletes along with the record.
  const dies = (
    await sql<{ t: string; c: string }>`
      select k.conrelid::regclass::text as t, a.attname as c from pg_constraint k
        join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
       where k.contype = 'f' and k.confdeltype = 'c' and k.confrelid = ${table}::regclass`.execute(db)
  ).rows;
  const records = await recordTables(orgId);
  const inside = new Set<string>();
  const found = new Set<string>();
  const needle = `%${likeEscape(id)}%`;
  const naming = await tablesNaming(db, columns, needle);
  for (const { t, c } of columns) {
    if (!naming.has(t) || (t === table && c === "id")) continue;
    // Every row that names it: a limit would leave the one that matters unread.
    const rows = (await sql<Record<string, unknown>>`select * from ${sql.table(t)} where ${sql.ref(c)}::text like ${needle}`.execute(db)).rows;
    const sitsIn = records.has(t) && (c === "location_id" || dies.some((d) => d.t === t && d.c === c));
    const system = MADE_BY_THE_SYSTEM.find((m) => m.table === t);
    const mine = brought.rows.get(t);
    for (const row of rows) {
      if (t === table && row.id === id) continue;
      // Its own picture on it, never a file a person attached beside that.
      if (mine?.has(String(row.id ?? row.entity_id)) || brought.files.has(String(row.file_id)) || system?.asMade(row, made)) continue;
      const name = sitsIn ? (row.name ?? row.title) : null;
      if (name) inside.add(String(name));
      else found.add(t);
    }
  }
  return { inside: [...inside], other: [...found].map((t) => t.replace(/_/g, " ")) };
}

async function judged(orgId: string, tokenId: string | null, kind: string, id: string): Promise<Judged> {
  // Without a writer that reads it there is no Recently deleted to come back from.
  const writer = await getHistoryWriterFor(orgId, kind);
  const table = await historyTableFor(orgId, kind);
  if (!writer?.snapshot || !table) throw new Refused("this kind of record cannot be put back once removed");
  const db = (await platform().tenants.getDb(orgId)) as Db;
  const ref = { kind: await baseKindOf(orgId, kind), id };
  const lines = await linesOf(orgId, id);
  const row = (await sql<Record<string, unknown>>`select * from ${sql.table(table)} where id = ${id}`.execute(db)).rows[0];
  if (!row) throw new Refused("it is not there");
  const hanging = await hangingOn(orgId, ref);
  const madeAt = lines[0]?.at ?? 0;
  const brought = await broughtWith(orgId, ref, { until: new Date(madeAt + INTAKE_MS), tokenId });
  const held = await holders(orgId, db, table, id, brought, madeAt);
  for (const { store, words } of Object.values(HOLDS_A_RECORD)) if (hanging[store]?.length && !held.other.includes(words)) held.other.push(words);
  for (const [store, ids] of Object.entries(hanging)) {
    const unworded = SATELLITE_TABLES.some((t) => t.db === "meta" && t.table === store && !HOLDS_A_RECORD[store]);
    if (unworded && ids.length) held.other.push(store.replace(/_/g, " "));
  }
  const stamp = stampOf(row);
  const why = takeBackRefusal({ tokenId, lines, touchedAt: stamp, dependsOn: held.other, inside: held.inside, now: Date.now() });
  if (why) throw new Refused(why);
  return { title: String(row.name ?? row.title ?? "the record"), lines, stamp, hanging, madeAt };
}

/** Why it must go back, or null. A read that fails is a reason. */
async function changedUnderneath(orgId: string, tokenId: string, kind: string, id: string, before: Judged): Promise<string | null> {
  try {
    const kept = await deleted.get(orgId, kind, id);
    return appearedMeanwhile({
      before,
      tokenId,
      lines: await linesOf(orgId, id),
      stamp: kept ? stampOf(kept.image) : null,
      took: kept ? wentWithIt({ id, until: before.madeAt + INTAKE_MS }, kept) : [],
      hanging: await hangingOn(orgId, { kind: await baseKindOf(orgId, kind), id }),
    });
  } catch {
    return "it could not be checked after removing it";
  }
}

const whyOf = (e: unknown): string => (e instanceof Refused ? e.message : "it could not be checked just now");

/** Why the caller may not take this back, or null. Changes nothing. */
export async function takeBackBlocker(orgId: string, tokenId: string | null, kind: string, id: string): Promise<string | null> {
  return judged(orgId, tokenId, kind, id).then(() => null, whyOf);
}

/** The kind's own delete, then whether the record is gone: its row missing AND
 *  a copy kept. No answer of the delete's is proof either way. */
async function removed(orgId: string, kind: string, id: string, door: TakeBackDoor): Promise<{ gone: boolean; said?: string }> {
  let said: string | undefined;
  try {
    const res = await apiFetch(`${selfOrigin()}/api/v1/orgs/${door.orgSlug}${door.path}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${await signSession(door.userId)}`, "x-cobblr-client": "cobb" },
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      said = body.error?.message ?? `its delete was refused (${res.status})`;
    }
  } catch {
    said = "its delete did not answer";
  }
  try {
    testFaultHere("platform.take-back-verify", orgId);
    const table = await historyTableFor(orgId, kind);
    const db = (await platform().tenants.getDb(orgId)) as Db;
    // A soft delete (a file's) keeps the row and stamps it.
    const row = (await sql<{ deleted_at?: unknown }>`select * from ${sql.table(table!)} where id = ${id}`.execute(db)).rows[0];
    const there = !!row && !row.deleted_at;
    return { gone: !there && !!(await deleted.get(orgId, kind, id)), said };
  } catch {
    return { gone: false, said };
  }
}

/** Everything after the delete. Nothing here may say the record was left alone
 *  unless it was put back. */
async function afterRemoval(orgId: string, tokenId: string, kind: string, id: string, before: Judged): Promise<TakenBack> {
  const done = { ok: true as const, kind, id, title: before.title };
  const why = await changedUnderneath(orgId, tokenId, kind, id, before);
  if (why) {
    try {
      testFaultHere("platform.take-back-restore", orgId);
      if (await deleted.restore(orgId, kind, id)) return { ok: false, sent: true, why: `${why}, so it was put back` };
    } catch (e) {
      console.warn(`[take-back] restore ${kind} ${id}: ${(e as Error).message}`);
    }
    return { ...done, trouble: `${why}, and putting it back failed` };
  }
  try {
    testFaultHere("platform.take-back-after-delete", orgId);
    const ref = { kind: await baseKindOf(orgId, kind), id };
    for (const p of deleted.participantsOf()) await p.takeBack?.(orgId, ref);
    return done;
  } catch (e) {
    console.warn(`[take-back] after removing ${kind} ${id}: ${(e as Error).message}`);
    return { ...done, trouble: "what was filed with it could not be put back in the inbox" };
  }
}

export async function takeBack(orgId: string, tokenId: string | null, kind: string, id: string, door: TakeBackDoor): Promise<TakenBack> {
  let before: Judged;
  try {
    before = await judged(orgId, tokenId, kind, id);
    await testPauseHere("platform.take-back-before-delete", orgId);
  } catch (e) {
    if (!(e instanceof Refused)) console.warn(`[take-back] ${kind} ${id}: ${(e as Error).message}`);
    return { ok: false, why: whyOf(e) };
  }
  const removal = await removed(orgId, kind, id, door);
  if (!removal.gone) return { ok: false, sent: true, why: `could not tell whether it was removed${removal.said ? ` (${removal.said})` : ""}: look in the list and in Recently deleted` };
  const out = await afterRemoval(orgId, tokenId!, kind, id, before);
  return out.ok && removal.said ? { ...out, trouble: out.trouble ?? removal.said } : out;
}
