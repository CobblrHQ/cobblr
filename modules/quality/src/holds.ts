import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// Holds: what may not be used, continued or sent until somebody says so.
//
// Nothing else in the product reads this table. Inventory, builds and sales ask
// platform().blocks, and blocksFor below is the answer.

import { ActionRefusal, BLOCKED_ACTS, platform, type BlockQuery, type BlockedAct, type RecordBlock } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import type { Hold, QualityDB } from "./db.js";
import { holdNumber } from "./rules.js";
import { isStock, type Subject } from "./subject.js";

type Db = Kysely<QualityDB>;

export interface HoldInput {
  reason: string;
  /** How many of a stocked record; null for all of it. */
  qty?: number | null;
  /** One lot of a stocked record. */
  lot?: string | null;
  inspection_id?: string | null;
  ncr_id?: string | null;
}

const ref = (id: string) => ({ module: "quality", entityType: "hold", entityId: id });

/** Place a hold on the caller's transaction, with its history line. */
export async function placeHoldIn(trx: Db, log: (p: Parameters<ReturnType<typeof platform>["activity"]["log"]>[0]) => Promise<void>, orgId: string, userId: string | null, s: Subject, h: HoldInput): Promise<Hold> {
  if (!isStock(s) && (h.qty || h.lot)) throw new ActionRefusal(`A count or a lot can only be held on stock. Hold all of ${s.title}, or hold the part itself.`);
  const row = await trx
    .insertInto("quality_holds")
    .values({ subject_kind: s.kind, subject_id: s.id, subject_title: s.title, qty: h.qty == null ? null : String(h.qty), lot: h.lot ?? null, reason: h.reason, inspection_id: h.inspection_id ?? null, ncr_id: h.ncr_id ?? null, placed_by: userId })
    .returningAll()
    .executeTakeFirstOrThrow();
  await log({ orgId, userId, action: "hold_created", ref: ref(row.id), diff: { name: holdNumber(row.number), subject: s.title, reason: h.reason, ...(h.qty ? { qty: h.qty } : {}), ...(h.lot ? { lot: h.lot } : {}) } });
  await keepEvent(trx, `quality:hold:${row.id}`, "quality.hold.placed", { orgId, holdId: row.id, number: holdNumber(row.number), subjectKind: row.subject_kind, subjectId: row.subject_id, subjectTitle: row.subject_title, reason: row.reason });
  return row;
}

export const holdPlaced = async (orgId: string, _h: Hold, db?: unknown) =>
  deliverKeptEvents(orgId, db ?? await platform().tenants.getDb(orgId), [`quality:hold:${_h.id}`]);

const holdReleased = async (orgId: string, _h: Hold, db?: unknown) =>
  deliverKeptEvents(orgId, db ?? await platform().tenants.getDb(orgId), [`quality:hold:${_h.id}`]);

export async function placeHold(db: Db, orgId: string, userId: string | null, s: Subject, h: HoldInput): Promise<Hold> {
  const row = await platform().activity.transaction(orgId, db, (trx, log) => placeHoldIn(trx as Db, log, orgId, userId, s, h));
  await holdPlaced(orgId, row, db);
  return row;
}

/** Release on the caller's transaction. Null when it was not held any more. */
export async function releaseHoldIn(trx: Db, log: (p: Parameters<ReturnType<typeof platform>["activity"]["log"]>[0]) => Promise<void>, orgId: string, userId: string | null, id: string, note: string | null): Promise<Hold | null> {
  const row = await trx
    .updateTable("quality_holds")
    .set({ status: "released", released_by: userId, released_at: new Date(), release_note: note, updated_at: new Date() })
    .where("id", "=", id)
    .where("status", "=", "held")
    .returningAll()
    .executeTakeFirst();
  if (!row) return null;
  await log({ orgId, userId, action: "hold_released", ref: ref(row.id), diff: { name: holdNumber(row.number), subject: row.subject_title, ...(note ? { note } : {}) } });
  await keepEvent(trx, `quality:hold:${row.id}`, "quality.hold.released", { orgId, holdId: row.id, number: holdNumber(row.number), subjectKind: row.subject_kind, subjectId: row.subject_id, subjectTitle: row.subject_title });
  return row;
}

export async function releaseHold(db: Db, orgId: string, userId: string | null, id: string, note: string | null): Promise<Hold> {
  const hold = await db.selectFrom("quality_holds").selectAll().where("id", "=", id).executeTakeFirst();
  if (!hold) throw new ActionRefusal("That hold is not here any more.");
  // A hold from a report is let go by deciding what happens to the parts, so
  // nonconforming work never goes back into use with its report undecided.
  if (hold.ncr_id) {
    const ncr = await db.selectFrom("quality_ncrs").select(["number", "status", "disposition", "disposition_done"]).where("id", "=", hold.ncr_id).executeTakeFirst();
    if (ncr && (ncr.status === "open" || !ncr.disposition_done)) throw new ActionRefusal(`This hold belongs to NCR-${String(ncr.number).padStart(4, "0")}. Decide what happens to the parts there and the hold follows.`);
  }
  const row = await platform().activity.transaction(orgId, db, (trx, log) => releaseHoldIn(trx as Db, log, orgId, userId, id, note));
  if (!row) throw new ActionRefusal(`${holdNumber(hold.number)} is already released.`);
  await holdReleased(orgId, row, db);
  return row;
}

export async function announceReleased(orgId: string, rows: readonly Hold[], db?: unknown): Promise<void> {
  for (const r of rows) await holdReleased(orgId, r, db);
}

/** Every hold's answer to platform().blocks. */
export async function blocksFor(orgId: string, q: BlockQuery): Promise<RecordBlock[]> {
  const db = (q.db ?? (await platform().tenants.getDb(orgId))) as Db;
  const refs = await Promise.all(q.refs.map(async (r) => ({ id: r.id, kind: await platform().entities.baseKindOf(orgId, r.kind) })));
  const rows = await db
    .selectFrom("quality_holds")
    .selectAll()
    .where("status", "=", "held")
    .where("subject_id", "in", [...new Set(refs.map((r) => r.id))])
    .$if(!!q.act, (qb) => qb.where(sql<boolean>`${q.act} = any(acts)`))
    .orderBy("number")
    .execute();
  return rows
    .filter((h) => refs.some((r) => r.id === h.subject_id && r.kind === h.subject_kind))
    .map((h) => ({
      kind: "on-hold",
      source: { kind: "quality:hold", id: h.id },
      on: { kind: h.subject_kind, id: h.subject_id },
      since: h.created_at instanceof Date ? h.created_at.toISOString() : h.created_at ? String(h.created_at) : null,
      clearedBy: "An admin, or anyone granted Release a hold.",
      clearAction: "quality:release-hold",
      mayOverride: false,
      acts: h.acts,
      qty: h.qty === null ? null : Number(h.qty),
      lot: h.lot,
      sentence: `On hold (${holdNumber(h.number)}): ${h.reason.replace(/[.\s]+$/, "")}.`,
    }));
}

/** What rework leaves held: the work may go on, nothing may be used or sent. */
export const REWORK_ACTS: BlockedAct[] = BLOCKED_ACTS.filter((a) => a !== "start" && a !== "report");
export const ALL_ACTS: BlockedAct[] = [...BLOCKED_ACTS];
