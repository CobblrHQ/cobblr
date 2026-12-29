// "Which spool is on this slot?", one question per slot (#10018).
//
// The printer's tray colour is a setting, not a sensor, so a change in it is
// only ever a reason to ASK, once, and what a person answers outranks it. This
// file is the tenant's memory of both: the one open question a slot may have,
// and the answers that stand against the printer's colour until the slot reads
// empty or its material changes. All SQL over digifab_slot_questions.

import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";

/** Questions that come together are asked together: the card waits this long for the next slot, and never longer
 *  than GATHER_MAX_MS after the first. */
export const GATHER_MS = 30_000;
export const GATHER_MAX_MS = 5 * 60_000;

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

export interface SlotReading {
  type: string | null;
  color: string | null;
  /** Something is in the tray (true), nothing is (false), or the printer does not say (null). */
  present?: boolean | null;
}

export interface OpenQuestion {
  id: string;
  machineId: string;
  slot: string;
  type: string | null;
  color: string | null;
  changedAt: Date;
  askedAt: Date | null;
  chainId?: string | null;
  cardId?: string | null;
}

const toOpen = (r: { id: string; machine_id: string; slot: string; reading_type: string | null; reading_color: string | null; changed_at: Date; asked_at: Date | null; chain_id: string | null; card_id: string | null }): OpenQuestion => ({
  cardId: r.card_id, chainId: r.chain_id, id: r.id, machineId: r.machine_id, slot: r.slot, type: r.reading_type, color: r.reading_color, changedAt: r.changed_at, askedAt: r.asked_at,
});

/** What the printer's own tray last said for a slot of this machine. */
export async function readingFor(db: Kysely<DigifabDB>, machineId: string, slot: string): Promise<SlotReading | null> {
  const links = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id"]).where("machine_id", "=", machineId).execute();
  if (!links.length) return null;
  const rows = await db.selectFrom("digifab_tray_readings").select(["tray_type", "tray_color", "present", "changed_at"]).where("slot", "=", slot)
    .where((eb) => eb.or(links.map((l) => eb.and([eb("connection_id", "=", l.connection_id), eb("serial", "=", l.remote_device_id)]))))
    .orderBy("changed_at", "desc").limit(1).execute();
  const r = rows[0];
  return r ? { type: r.tray_type, color: r.tray_color, present: r.present } : null;
}

/** The slot's open question, if it has one. */
export async function openFor(db: Kysely<DigifabDB>, machineId: string, slot: string): Promise<OpenQuestion | null> {
  const r = await db.selectFrom("digifab_slot_questions").selectAll().where("machine_id", "=", machineId).where("slot", "=", slot).where("closed_at", "is", null).executeTakeFirst();
  return r ? toOpen(r) : null;
}

/** A question for this slot and reading: the open one is moved to the new
 *  reading (and its settle time with it), never doubled. */
export async function askAbout(db: Kysely<DigifabDB>, machineId: string, slot: string, reading: SlotReading, quiet = false, chainId?: string): Promise<OpenQuestion> {
  const row = await db.insertInto("digifab_slot_questions")
    .values({ machine_id: machineId, slot, reading_type: reading.type, reading_color: reading.color, quiet, chain_id: chainId ?? null })
    .onConflict((oc) => oc.columns(["machine_id", "slot"]).where("closed_at", "is", null).doUpdateSet({
      reading_type: reading.type, reading_color: reading.color,
      ...(chainId ? { chain_id: sql<string>`coalesce(digifab_slot_questions.chain_id, ${chainId})` } : {}),
      quiet: sql<boolean>`digifab_slot_questions.quiet and ${quiet}`,
      changed_at: sql<Date>`case when digifab_slot_questions.reading_type is not distinct from ${reading.type} and digifab_slot_questions.reading_color is not distinct from ${reading.color} then digifab_slot_questions.changed_at else now() end`,
    }))
    .returningAll().executeTakeFirstOrThrow();
  return toOpen(row);
}

/** Close whatever question the slot has open, without an answer. */
export async function closeOpen(db: Kysely<DigifabDB>, machineId: string, slot: string, how: "dismissed" | "cleared" | "matched"): Promise<void> {
  await db.updateTable("digifab_slot_questions").set({ closed_at: new Date(), closed_how: how }).where("machine_id", "=", machineId).where("slot", "=", slot).where("closed_at", "is", null).execute();
}

/** A person said which spool is on the slot, in any door (the question's page,
 *  the Loaded panel, an assistant's load). Closes the open question and keeps the
 *  answer standing. */
export async function recordAnswer(db: Kysely<DigifabDB>, machineId: string, slot: string, partId: string): Promise<void> {
  const material = (await readingFor(db, machineId, slot))?.type ?? null;
  const now = new Date();
  await db.updateTable("digifab_slot_questions").set({ released_at: now }).where("machine_id", "=", machineId).where("slot", "=", slot).where("closed_how", "=", "answered").where("released_at", "is", null).execute();
  const closed = await db.updateTable("digifab_slot_questions").set({ closed_at: now, closed_how: "answered", part_id: partId, material }).where("machine_id", "=", machineId).where("slot", "=", slot).where("closed_at", "is", null).returning("id").execute();
  if (!closed.length) await db.insertInto("digifab_slot_questions").values({ machine_id: machineId, slot, reading_type: material, reading_color: null, closed_at: now, closed_how: "answered", part_id: partId, material, asked_at: now }).execute();
}

/** The answers still standing for a machine, by slot. */
export async function standingAnswers(db: Kysely<DigifabDB>, machineId: string): Promise<Map<string, { partId: string; material: string | null }>> {
  const rows = await db.selectFrom("digifab_slot_questions").select(["slot", "part_id", "material"]).where("machine_id", "=", machineId).where("closed_how", "=", "answered").where("released_at", "is", null).orderBy("closed_at", "desc").execute();
  const out = new Map<string, { partId: string; material: string | null }>();
  for (const r of rows) if (r.part_id && !out.has(r.slot)) out.set(r.slot, { partId: r.part_id, material: r.material });
  return out;
}

/** The slot read empty or changed material: its answer binds no more. */
export async function releaseAnswer(db: Kysely<DigifabDB>, machineId: string, slot: string): Promise<void> {
  await db.updateTable("digifab_slot_questions").set({ released_at: new Date() }).where("machine_id", "=", machineId).where("slot", "=", slot).where("closed_how", "=", "answered").where("released_at", "is", null).execute();
}

/** Does a standing answer still hold against what the printer reads now? */
export function answerHolds(answer: { partId: string; material: string | null } | undefined, loadedPartId: string | undefined, readType: string | null): boolean {
  if (!answer || !loadedPartId || answer.partId !== loadedPartId) return false;
  return !!readType && (answer.material == null || norm(answer.material) === norm(readType));
}

/** When each spool was last answered onto this machine, newest first: "the last ones loaded there". */
export async function lastLoadedHere(db: Kysely<DigifabDB>, machineId: string): Promise<Map<string, string>> {
  const rows = await db.selectFrom("digifab_slot_questions").select(["part_id", "closed_at"]).where("machine_id", "=", machineId).where("closed_how", "=", "answered").orderBy("closed_at", "desc").limit(50).execute();
  const out = new Map<string, string>();
  for (const r of rows) if (r.part_id && r.closed_at && !out.has(r.part_id)) out.set(r.part_id, r.closed_at.toISOString());
  return out;
}

/** The slot each spool was last said to be in on this printer, by part. */
export async function lastLoadedSlots(db: Kysely<DigifabDB>, machineId: string): Promise<Map<string, string>> {
  const rows = await db.selectFrom("digifab_slot_questions").select(["part_id", "slot", "closed_at"]).where("machine_id", "=", machineId).where("closed_how", "=", "answered").orderBy("closed_at", "desc").limit(50).execute();
  const out = new Map<string, string>();
  for (const r of rows) if (r.part_id && !out.has(r.part_id)) out.set(r.part_id, r.slot);
  return out;
}

/** Is this slot a tray of the AMS (as against the external holder, which is the slot after the last tray: the
 *  last slot of a printer whose slot count is one past a multiple of four)? A spool in an AMS tray tends to stay put. */
export async function isAmsSlot(db: Kysely<DigifabDB>, machineId: string, slot: string): Promise<boolean> {
  const row = await db.selectFrom("digifab_machine_slots").select("slots").where("machine_id", "=", machineId).executeTakeFirst();
  const slots = row?.slots ?? 1;
  return !(Number(slot) === slots && slots % 4 === 1);
}

/** Every open question of the workspace nobody was told about, once there is one worth telling and no more are
 *  coming. The quiet ones ride along: one message for all of them. Claimed as they are read, so of two servers
 *  only one sends. `waits`: something is still gathering. */
export const QUESTION_CLAIM_MS = 10 * 60_000;

export async function claimUnsent(db: Kysely<DigifabDB>, now: Date = new Date()): Promise<{ questions: OpenQuestion[]; waits: boolean }> {
  const open = await db.selectFrom("digifab_slot_questions").select(["quiet", "changed_at", "asking_at"]).where("closed_at", "is", null).where("asked_at", "is", null).execute();
  const news = open.filter((q) => !q.quiet).map((q) => new Date(q.changed_at).getTime());
  if (!news.length) return { questions: [], waits: false };
  if (now.getTime() - Math.max(...news) < GATHER_MS && now.getTime() - Math.min(...news) < GATHER_MAX_MS) return { questions: [], waits: true };
  const rows = await db.updateTable("digifab_slot_questions").set({ asking_at: now }).where("closed_at", "is", null).where("asked_at", "is", null)
    .where(({ or, eb }) => or([eb("asking_at", "is", null), eb("asking_at", "<", new Date(now.getTime() - QUESTION_CLAIM_MS))])).returningAll().execute();
  return { questions: rows.map(toOpen).sort((a, b) => a.changedAt.getTime() - b.changedAt.getTime()), waits: rows.length < open.length };
}

/** A print used a slot nobody named a spool for: now the answer matters, so a quiet question is worth a message. */
export async function wakeQuestion(db: Kysely<DigifabDB>, machineId: string, slot: string): Promise<boolean> {
  const rows = await db.updateTable("digifab_slot_questions").set({ quiet: false }).where("machine_id", "=", machineId).where("slot", "=", slot).where("closed_at", "is", null).where("asked_at", "is", null).returning("id").execute();
  return rows.length > 0;
}

/** Every other slot of the workspace with an open question, oldest first: what the page offers next. */
export async function otherOpen(db: Kysely<DigifabDB>, machineId: string, slot: string): Promise<Array<{ machineId: string; slot: string }>> {
  const rows = await db.selectFrom("digifab_slot_questions").select(["machine_id", "slot"]).where("closed_at", "is", null).orderBy("changed_at").limit(50).execute();
  return rows.filter((r) => r.machine_id !== machineId || r.slot !== slot).map((r) => ({ machineId: r.machine_id, slot: r.slot }));
}
