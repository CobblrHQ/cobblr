// platform().roomQuestions: a question for whoever stands at the machine
// (#10292). The shape is packages/platform-contract/src/room-question.ts, the
// limits and the order are room-question-rules.ts.
//
// One question per key is open in a workspace. It ends one way, once: a
// person answers it, its time runs out, or its asker takes it back. Which of
// them won is decided by the row itself (one UPDATE that only an open row
// matches), so two people pressing at the same second give one answer and
// the second is told who was first. The asker hears how it ended at least
// once: straight after, and again from a sweep while its handler throws.
//
// Nothing here runs an effect. An answer is what a person said; the asker's
// own handler decides what follows, and an expired or withdrawn question
// reaches it as exactly that, never as an answer.

import { sql, type Selectable } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { OpenRoomQuestion, PlatformRoomQuestions, RoomQuestionInput, RoomQuestionOutcome } from "@cobblr/platform-contract/room-question";
import {
  ROOM_ASSISTANT_SOURCE,
  ROOM_LIMITS,
  ROOM_NOT_HERE,
  ROOM_URGENCIES,
  byRoomUrgency,
  cleanRoomQuestion,
  roomMayGive,
  type RoomMay,
  type RoomQuestionView,
} from "@cobblr/platform-contract/room-question-rules";
import { meta } from "../db/meta.js";
import type { RoomQuestionsTable } from "../db/schema.js";
import { notePassFailure } from "./pass-failures.js";
import { announceRoomChange } from "./room-stream.js";
import { ringRoomQuestion, settleRoomBell } from "./room-question-bell.js";

import type { Answering } from "./screen-questions.js";
export type RoomQuestionRow = Selectable<RoomQuestionsTable>;

/** Tries to tell an asker how its question ended before giving up. */
export const ROOM_DELIVERY_TRIES = 8;
/** The wait after each failed try, in seconds; the sweep comes every 30. */
const RETRY_AFTER_S = [5, 30, 60, 120, 300, 900, 1800];
/** A delivery in hand holds its row this long, renewed while its handler
 *  runs, so a second process never hands over the same outcome beside it and
 *  one that died is taken up again within a minute. */
const LEASE_S = 60;
const KEEP_CLOSED_DAYS = 30;

/** An ask the kernel turned down, with the reason in a sentence. */
export class RoomQuestionRefused extends Error {
  constructor(message: string, readonly code: "bad_question" | "key_taken" | "too_many_open") {
    super(message);
    this.name = "RoomQuestionRefused";
  }
}

type Handler = (q: OpenRoomQuestion, outcome: RoomQuestionOutcome) => Promise<void>;
const handlers = new Map<string, Handler>();

export function openOf(r: RoomQuestionRow): OpenRoomQuestion {
  return {
    id: r.id,
    orgId: r.org_id,
    key: r.key,
    source: r.source,
    subject: r.subject,
    sentence: r.sentence,
    detail: r.detail,
    answers: r.answers,
    scan: r.scan === "filament-spool" ? "filament-spool" : null,
    imageFileId: r.image_file_id,
    urgency: r.urgency,
    askedAt: r.asked_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
  };
}

export function viewOf(r: RoomQuestionRow): RoomQuestionView {
  const q = openOf(r);
  return {
    id: q.id,
    revision: r.revision,
    byAssistant: r.source === ROOM_ASSISTANT_SOURCE,
    subject: q.subject ?? null,
    sentence: q.sentence,
    detail: q.detail ?? null,
    answers: [...q.answers],
    scan: q.scan ?? null,
    imageFileId: q.imageFileId ?? null,
    urgency: q.urgency,
    askedAt: q.askedAt,
    expiresAt: q.expiresAt,
  };
}

/** How it ended, or null while it is open. An open row past its time is not
 *  answered and not open: it reads as expired before the sweep says so. */
export function outcomeOf(r: RoomQuestionRow, now = Date.now()): RoomQuestionOutcome | null {
  const at = (r.closed_at ?? r.expires_at).toISOString();
  if (r.state === "answered") {
    return { state: "answered", answerId: r.answer_id, scanned: r.scanned, by: { userId: r.answered_by, name: r.answered_name ?? "Someone" }, at };
  }
  if (r.state === "withdrawn") return { state: "withdrawn", at };
  if (r.state === "expired" || r.expires_at.getTime() <= now) return { state: "expired", at };
  return null;
}

/** What a person reads and presses: when it changes, an earlier press is stale. */
function wordsOf(q: Pick<OpenRoomQuestion, "sentence" | "detail" | "answers" | "scan" | "imageFileId" | "subject">): string {
  return JSON.stringify([
    q.sentence,
    q.detail ?? null,
    q.scan ?? null,
    q.imageFileId ?? null,
    q.subject ? [q.subject.kind, q.subject.id, q.subject.name] : null,
    q.answers.map((a) => [a.id, a.label, a.effect, a.swatch ?? null]),
  ]);
}

// ── Asking ─────────────────────────────────────────────────────────────────

/** Ask, or put new words to the question that stands under this key. */
export async function askRoomQuestion(input: RoomQuestionInput, askedBy: string | null = null): Promise<RoomQuestionRow> {
  const clean = cleanRoomQuestion(input);
  if (!clean.ok) throw new RoomQuestionRefused(clean.message, "bad_question");
  const q = clean.question;
  const words = {
    subject: (q.subject ? JSON.stringify(q.subject) : null) as never,
    sentence: q.sentence,
    detail: q.detail ?? null,
    answers: JSON.stringify(q.answers) as never,
    scan: q.scan ?? null,
    image_file_id: q.imageFileId ?? null,
    urgency: q.urgency,
    expires_at: q.expiresAt,
  };
  const { lapsed, row, before } = await meta.transaction().execute(async (trx) => {
    // One asker at a time per key, or two first asks race the unique index;
    // one at a time per person for an assistant's, or two slip past the limit.
    const lock = q.source === ROOM_ASSISTANT_SOURCE ? `room-ask:${input.orgId}:${askedBy ?? ""}` : `room-ask:${input.orgId}:${q.key}`;
    await sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`.execute(trx);
    // A question whose time has run out is not the one that stands.
    const lapsed = await trx.updateTable("room_questions")
      .set({ state: "expired", closed_at: sql<Date>`expires_at`, next_delivery_at: sql<Date>`now()` })
      .where("org_id", "=", input.orgId).where("key", "=", q.key).where("state", "=", "open").where("expires_at", "<=", sql<Date>`now()`)
      .returningAll().execute();
    const standing = await trx.selectFrom("room_questions").selectAll()
      .where("org_id", "=", input.orgId).where("key", "=", q.key).where("state", "=", "open")
      .forUpdate().executeTakeFirst();
    if (standing) {
      if (standing.source !== q.source || standing.asked_by !== askedBy) {
        throw new RoomQuestionRefused("Another asker has an open question under that key.", "key_taken");
      }
      const changed = wordsOf(openOf(standing)) !== wordsOf(q);
      const row = await trx.updateTable("room_questions")
        .set({ ...words, revision: changed ? standing.revision + 1 : standing.revision })
        .where("id", "=", standing.id).returningAll().executeTakeFirstOrThrow();
      return { lapsed, row, before: standing };
    }
    const open = await trx.selectFrom("room_questions")
      .select((eb) => [
        eb.fn.countAll<string>().as("all"),
        sql<string>`count(*) filter (where source = ${ROOM_ASSISTANT_SOURCE} and asked_by is not distinct from ${askedBy}::uuid)`.as("mine"),
      ])
      .where("org_id", "=", input.orgId).where("state", "=", "open").where("expires_at", ">", sql<Date>`now()`)
      .executeTakeFirstOrThrow();
    if (q.source === ROOM_ASSISTANT_SOURCE && Number(open.mine) >= ROOM_LIMITS.openPerAsker) {
      throw new RoomQuestionRefused(`You already have ${ROOM_LIMITS.openPerAsker} questions waiting for an answer. Read or withdraw one first.`, "too_many_open");
    }
    if (Number(open.all) >= ROOM_LIMITS.openPerOrg) {
      throw new RoomQuestionRefused("This workspace has too many questions waiting. Answer some first.", "too_many_open");
    }
    const row = await trx.insertInto("room_questions")
      .values({ org_id: input.orgId, key: q.key, source: q.source, asked_by: askedBy, ...words })
      .returningAll().executeTakeFirstOrThrow();
    return { lapsed, row, before: null };
  });
  for (const r of lapsed) closed(r);
  announceRoomChange(row.org_id, row.id);
  const louder = !!before && ROOM_URGENCIES.indexOf(row.urgency) < ROOM_URGENCIES.indexOf(before.urgency);
  if (!before || louder || row.revision !== before.revision) {
    await ringRoomQuestion(row, !before ? "new" : louder ? "louder" : "changed")
      .catch((err) => console.error("[room] the notice for a question was not sent:", (err as Error).message));
  }
  return row;
}

// ── Ending ─────────────────────────────────────────────────────────────────

/** After a question ended and its row says so: the screens and the bells
 *  close, and the asker is told. Never inside a transaction. */
function closed(row: RoomQuestionRow): void {
  announceRoomChange(row.org_id, row.id);
  // DETACHED: the row already holds how it ended; the sweep takes up whatever does not finish here.
  void settleRoomBell(row.org_id, row.id).catch((err) => console.error("[room] a question's notices were not closed:", (err as Error).message));
  // DETACHED: a slow or failing asker never holds the person who answered.
  void deliverRoomOutcome(row.id).catch((err) => console.error("[room] an outcome was not handed over:", (err as Error).message));
}

export async function withdrawRoomQuestion(orgId: string, key: string): Promise<void> {
  // SAYS-WHY: the asker took it back; the row keeps that it was withdrawn, or had already run out.
  const rows = await meta.updateTable("room_questions")
    .set({
      state: sql<"withdrawn">`case when expires_at <= now() then 'expired' else 'withdrawn' end`,
      closed_at: sql<Date>`least(expires_at, now())`,
      next_delivery_at: sql<Date>`now()`,
    })
    .where("org_id", "=", orgId).where("key", "=", key).where("state", "=", "open")
    .returningAll().execute();
  for (const r of rows) closed(r);
}

/** Every open question in the workspace, most urgent first. */
export async function openRoomRows(orgId: string): Promise<RoomQuestionRow[]> {
  const rows = await meta.selectFrom("room_questions").selectAll()
    .where("org_id", "=", orgId).where("state", "=", "open").where("expires_at", ">", sql<Date>`now()`)
    .execute();
  return rows.sort((a, b) => byRoomUrgency(openOf(a), openOf(b)));
}

export async function readRoomQuestion(orgId: string, id: string): Promise<RoomQuestionRow | null> {
  return (await meta.selectFrom("room_questions").selectAll().where("org_id", "=", orgId).where("id", "=", id).executeTakeFirst()) ?? null;
}

export interface RoomAnswerer {
  /** The person, or null for a screen nobody signed in at. */
  userId: string | null;
  name: string;
  may: RoomMay;
}

export type RoomAnswerResult =
  | { ok: true; row: RoomQuestionRow }
  | { ok: false; status: 400 | 403 | 404 | 409 | 410; code: "bad_answer" | "not_here" | "not_found" | "already_answered" | "changed" | "withdrawn" | "expired"; message: string };

/** Why a question can no longer be answered, in a sentence. */
function overRefusal(r: RoomQuestionRow): RoomAnswerResult {
  const how = outcomeOf(r);
  if (how?.state === "answered") {
    const label = r.answers.find((a) => a.id === how.answerId)?.label;
    return { ok: false, status: 409, code: "already_answered", message: `${how.by.name} answered first${label ? `: ${label}` : ""}.` };
  }
  if (how?.state === "withdrawn") return { ok: false, status: 410, code: "withdrawn", message: "The machine no longer needs an answer." };
  if (how?.state === "expired") return { ok: false, status: 410, code: "expired", message: "That question ran out of time. Nothing was done." };
  return { ok: false, status: 409, code: "changed", message: "The question changed while you were reading. Look again." };
}

/** Answer, once. Who may answer is the caller's to decide (routes/room.ts and
 *  the notification's button); which answers this screen may give is decided
 *  here, for every door. */
export async function answerRoomQuestion(p: { orgId: string; id: string; revision: number; answerId: string | null; scanned: string | null; by: RoomAnswerer }): Promise<RoomAnswerResult> {
  const row = await readRoomQuestion(p.orgId, p.id);
  if (!row) return { ok: false, status: 404, code: "not_found", message: "No such question." };
  if (outcomeOf(row)) return overRefusal(row);
  if (row.revision !== p.revision) return overRefusal(row);
  const scanned = p.scanned?.trim() || null;
  if (scanned && (!row.scan || scanned.length > ROOM_LIMITS.scanned)) return { ok: false, status: 400, code: "bad_answer", message: "This question does not ask for a scan." };
  const answer = p.answerId === null ? null : row.answers.find((a) => a.id === p.answerId);
  if (answer === undefined || (!answer && !scanned)) return { ok: false, status: 400, code: "bad_answer", message: "That is not one of this question's answers." };
  if (answer && answer.effect !== "say" && !roomMayGive(p.by.may, answer.effect)) {
    return { ok: false, status: 403, code: "not_here", message: ROOM_NOT_HERE[answer.effect] };
  }
  const won = await meta.updateTable("room_questions")
    .set({
      state: "answered",
      answer_id: answer?.id ?? null,
      scanned,
      answered_by: p.by.userId,
      answered_name: p.by.name.slice(0, 120),
      closed_at: sql<Date>`now()`,
      next_delivery_at: sql<Date>`now()`,
    })
    // The lock: only an open question, still in its time, with the words this person read.
    .where("id", "=", row.id).where("org_id", "=", p.orgId).where("state", "=", "open")
    .where("revision", "=", p.revision).where("expires_at", ">", sql<Date>`now()`)
    .returningAll().executeTakeFirst();
  if (!won) {
    const now = await readRoomQuestion(p.orgId, p.id);
    return now ? overRefusal(now) : { ok: false, status: 404, code: "not_found", message: "No such question." };
  }
  closed(won);
  return { ok: true, row: won };
}

// ── Telling the asker ──────────────────────────────────────────────────────

/** Hand one ended question to its asker, if it is due and nobody else is. */
export async function deliverRoomOutcome(id: string): Promise<void> {
  const claimed = await meta.updateTable("room_questions")
    .set({ delivery_attempts: sql<number>`delivery_attempts + 1`, next_delivery_at: sql<Date>`now() + make_interval(secs => ${LEASE_S})` })
    .where("id", "=", id).where("state", "<>", "open").where("delivered_at", "is", null)
    .where("delivery_attempts", "<", ROOM_DELIVERY_TRIES).where("next_delivery_at", "<=", sql<Date>`now()`)
    .returningAll().executeTakeFirst();
  if (!claimed) return;
  // SINGLE-PROCESS-SAFE: keeps this one delivery's own lease while its handler runs.
  const renew = setInterval(() => {
    void meta.updateTable("room_questions").set({ next_delivery_at: sql<Date>`now() + make_interval(secs => ${LEASE_S})` })
      .where("id", "=", id).where("delivered_at", "is", null).execute().catch(() => undefined);
  }, (LEASE_S * 1000) / 3);
  renew.unref();
  let error: string | null = null;
  try {
    // An assistant's question has no handler: the asker reads it by its id.
    if (claimed.source !== ROOM_ASSISTANT_SOURCE) {
      const handler = handlers.get(claimed.source);
      if (!handler) throw new Error(`nothing here listens for ${claimed.source}`);
      await handler(openOf(claimed), outcomeOf(claimed)!);
    }
  } catch (err) {
    notePassFailure("platform.room-questions", claimed.org_id, err);
    error = (err as Error).message || "failed";
  } finally {
    clearInterval(renew);
  }
  if (error === null) {
    await meta.updateTable("room_questions").set({ delivered_at: sql<Date>`now()`, delivery_error: null }).where("id", "=", id).execute();
    return;
  }
  const wait = RETRY_AFTER_S[Math.min(claimed.delivery_attempts, RETRY_AFTER_S.length) - 1]!;
  await meta.updateTable("room_questions")
    .set({ delivery_error: error.slice(0, 500), next_delivery_at: sql<Date>`now() + make_interval(secs => ${wait})` })
    .where("id", "=", id).execute();
  const last = claimed.delivery_attempts >= ROOM_DELIVERY_TRIES;
  console.error(`[room] ${claimed.source} did not take a question's outcome (try ${claimed.delivery_attempts}${last ? ", the last" : ""}): ${error}`);
}

/** One workspace's round: end what ran out, hand over what is due, drop what is old. */
export async function sweepRoomQuestions(orgId: string): Promise<void> {
  const lapsed = await meta.updateTable("room_questions")
    .set({ state: "expired", closed_at: sql<Date>`expires_at`, next_delivery_at: sql<Date>`now()` })
    .where("org_id", "=", orgId).where("state", "=", "open").where("expires_at", "<=", sql<Date>`now()`)
    .returningAll().execute();
  for (const r of lapsed) {
    announceRoomChange(r.org_id, r.id);
    await settleRoomBell(r.org_id, r.id);
  }
  const due = await meta.selectFrom("room_questions").select("id")
    .where("org_id", "=", orgId).where("state", "<>", "open").where("delivered_at", "is", null)
    .where("delivery_attempts", "<", ROOM_DELIVERY_TRIES).where("next_delivery_at", "<=", sql<Date>`now()`)
    .orderBy("closed_at").limit(50).execute();
  for (const r of due) await deliverRoomOutcome(r.id);
  await meta.deleteFrom("room_questions").where("org_id", "=", orgId).where("state", "<>", "open")
    .where("closed_at", "<", sql<Date>`now() - make_interval(days => ${KEEP_CLOSED_DAYS})`).execute();
}

export function registerRoomQuestionsSweep(): void {
  // SAYS-WHY: a question that ran out says so on its own row, and its asker's handler explains what it does about it.
  // BORN WITH: a workspace starts with no questions; the same round serves new and existing ones.
  platform().sweeps.register({
    name: "platform.room-questions",
    everyMs: 30_000,
    firstAfterMs: 5_000,
    candidates: async (orgIds) => {
      if (!orgIds.length) return [];
      const rows = await sql<{ org_id: string }>`select distinct org_id from room_questions
        where org_id = any(${orgIds}::uuid[]) and (
          (state = 'open' and expires_at <= now())
          or (state <> 'open' and delivered_at is null and delivery_attempts < ${ROOM_DELIVERY_TRIES} and next_delivery_at <= now())
          or (state <> 'open' and closed_at < now() - make_interval(days => ${KEEP_CLOSED_DAYS})))`.execute(meta);
      return rows.rows.map((r) => r.org_id);
    },
    visit: async ({ orgId }) => sweepRoomQuestions(orgId),
  });
}

export const roomQuestions: PlatformRoomQuestions & Answering = {
  ask: async (q) => {
    if (q.source === ROOM_ASSISTANT_SOURCE) throw new RoomQuestionRefused("That source is the assistant's own route's.", "bad_question");
    return { id: (await askRoomQuestion(q)).id };
  },
  withdraw: withdrawRoomQuestion,
  open: async (orgId) => (await openRoomRows(orgId)).map(openOf),
  onOutcome: (source, handler) => void handlers.set(source, handler),
  // A wall screen paired to an app: screen-questions.ts has already decided
  // that this screen may give this answer, on this machine.
  answer: async ({ orgId, questionId, answerId, by }) => {
    const row = await readRoomQuestion(orgId, questionId);
    if (!row) return { state: "gone" };
    const r = await answerRoomQuestion({ orgId, id: questionId, revision: row.revision, answerId, scanned: null, by: { ...by, may: { heat: true, start: true, approvals: false } } });
    if (r.ok) return { state: "answered" };
    const how = outcomeOf((await readRoomQuestion(orgId, questionId)) ?? row);
    return how?.state === "answered" ? { state: "already", by: { name: how.by.name }, at: how.at } : { state: "gone" };
  },
};
