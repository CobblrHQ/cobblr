// An offer Cobb makes is a record (migration 0015 says why).
//
// A turn's result names its offers: `{ type: "proposal", proposal }` or
// `{ type: "proposals", items: [{ summary, proposal }] }`. Each one is kept
// here when the turn ends, and the result carries its id (`offer_id`), so the
// card a reloaded page, another tab or another device draws is this record,
// and Confirm runs the plan kept here, never a copy the browser sends back.
// An offer is answered once: confirming claims it atomically, so two tabs
// pressing Confirm run it once.

import { keepFiledReceipts } from "./chat-ledger.js";
import { platform } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import type { CoreAiDB, OfferStatus } from "../db.js";
import { isScriptPlan, outcomeText, PLAN_KEPT_HOURS, type ScriptPlan, type LineOutcome } from "@cobblr/platform-contract/script-plan";
import { overlaps, planTitle } from "./one-plan.js";
import { saysSomething } from "./says-something.js";

/** Offers are kept this long; a conversation older than this has moved on. */
export const OFFER_KEEP_DAYS = 30;

type Item = { summary?: unknown; proposal?: unknown; offer_id?: string };

/** Record every offer a turn's result makes, and stamp each with its id. */
export async function withOffers(
  db: Kysely<CoreAiDB>,
  userId: string,
  turnId: string | null,
  result: unknown,
  orgId?: string,
): Promise<unknown> {
  // Every road a turn ends on comes through here, so this is also where a
  // turn is held to ending on words (says-something.ts), once every card it
  // carries, its own and those relayed during it, is on it.
  if (!userId || !result || typeof result !== "object") return saysSomething(result);
  // A turn that ended in an error or a build carries no cards of its own; its
  // relayed offers still ride along below.
  const out = result as Record<string, unknown>;
  const items: Item[] =
    out.type === "proposal" && out.proposal ? [out as Item] : out.type === "proposals" && Array.isArray(out.items) ? (out.items as Item[]) : [];
  for (const it of items) {
    if (!it.proposal || it.offer_id) continue;
    const row = await db
      .insertInto("core_ai_offers")
      .values({ user_id: userId, turn_id: turnId, summary: String(it.summary ?? ""), proposal: JSON.stringify(it.proposal) } as never)
      .returning("id")
      .executeTakeFirstOrThrow();
    it.offer_id = row.id;
    if (orgId && isScriptPlan(it.proposal)) await notifyPlan(orgId, userId, row.id);
  }
  const final = saysSomething(turnId ? await withTurnOffers(db, userId, turnId, out, items) : out) as Record<string, unknown>;
  await replaceEarlierOffers(db, userId, cardsIn(final));
  return final;
}

function cardsIn(out: Record<string, unknown>): Item[] {
  return out.type === "proposal" && out.proposal ? [out as Item] : out.type === "proposals" && Array.isArray(out.items) ? (out.items as Item[]) : [];
}

/** A card left open by an earlier message, about the same records or the
 *  same feature as a card this one made, is replaced by it: never two live
 *  Confirms for one intent. It shows as "Replaced by the plan below". */
async function replaceEarlierOffers(db: Kysely<CoreAiDB>, userId: string, fresh: Item[]): Promise<void> {
  const mine = fresh.filter((it) => it.offer_id && it.proposal);
  if (!mine.length) return;
  const open = await db
    .selectFrom("core_ai_offers")
    .select(["id", "proposal"])
    .where("user_id", "=", userId)
    .where("status", "=", "open")
    .where("made_at", ">", sql<Date>`now() - interval '1 day'`)
    .execute();
  const freshIds = new Set(mine.map((it) => it.offer_id));
  const stale = open
    .filter((o) => !freshIds.has(o.id))
    .filter((o) => {
      const p = typeof o.proposal === "string" ? JSON.parse(o.proposal) : o.proposal;
      return mine.some((it) => overlaps(it.proposal, p));
    })
    .map((o) => o.id);
  if (!stale.length) return;
  await db
    .updateTable("core_ai_offers")
    .set({ status: "replaced", answered_at: sql`now()` } as never)
    .where("user_id", "=", userId)
    .where("status", "=", "open")
    .where("id", "in", stale)
    .execute();
}

/** The offers made DURING a turn (an assistant on a bridge offering a change
 *  through the relay, mid-answer) ride the turn's result as cards, after
 *  whatever it already carries: the same card the built-in path draws. */
async function withTurnOffers(
  db: Kysely<CoreAiDB>,
  userId: string,
  turnId: string,
  out: Record<string, unknown>,
  carried: Item[],
): Promise<Record<string, unknown>> {
  const have = new Set(carried.map((it) => it.offer_id).filter(Boolean));
  const made = (
    await db
      .selectFrom("core_ai_offers")
      .select(["id", "summary", "proposal"])
      .where("user_id", "=", userId)
      .where("turn_id", "=", turnId)
      .where("status", "=", "open")
      .orderBy("made_at", "asc")
      .execute()
  ).filter((r) => !have.has(r.id));
  if (!made.length) return out;
  const extra: Item[] = made.map((r) => ({
    summary: r.summary,
    proposal: typeof r.proposal === "string" ? JSON.parse(r.proposal) : r.proposal,
    offer_id: r.id,
  }));
  const before = out.type === "proposal" && out.proposal ? [{ summary: out.summary, proposal: out.proposal, offer_id: out.offer_id } as Item] : out.type === "proposals" ? carried : [];
  const all = [...before, ...extra];
  const merged: Record<string, unknown> = { ...out };
  delete merged.proposal;
  delete merged.summary;
  delete merged.offer_id;
  delete merged.items;
  if (all.length === 1) return { ...merged, type: "proposal", summary: all[0]!.summary, proposal: all[0]!.proposal, offer_id: all[0]!.offer_id };
  // A script's plan runs its own way, so it stays its own card.
  if (all.some((it) => isScriptPlan(it.proposal))) return { ...merged, type: "proposals", items: all };
  // One request, one plan (one-plan.ts): the cards offered during the turn
  // become the steps of one card, in the order they were offered, and the
  // separate offers are replaced by it, so none of them can run on its own.
  const steps = all.map((it) => ({ summary: String(it.summary ?? ""), proposal: it.proposal, undoable: null }));
  const title = planTitle(steps.map((x) => x.summary));
  const plan = { kind: "plan", title, steps };
  const row = await db
    .insertInto("core_ai_offers")
    .values({ user_id: userId, turn_id: turnId, summary: title, proposal: JSON.stringify(plan) } as never)
    .returning("id")
    .executeTakeFirstOrThrow();
  const parts = all.map((it) => it.offer_id).filter((x): x is string => !!x);
  if (parts.length) {
    await db
      .updateTable("core_ai_offers")
      .set({ status: "replaced", answered_at: sql`now()` } as never)
      .where("user_id", "=", userId)
      .where("status", "=", "open")
      .where("id", "in", parts)
      .execute();
  }
  return { ...merged, type: "proposal", summary: title, proposal: plan, offer_id: row.id };
}

export interface OfferState {
  id: string;
  summary: string;
  proposal: unknown;
  status: OfferStatus;
  outcome: unknown | null;
  made_at?: Date;
}

/** The person's own offers, by id. */
export async function readOffers(db: Kysely<CoreAiDB>, userId: string, ids: string[]): Promise<OfferState[]> {
  const wanted = ids.filter((i) => /^[0-9a-f-]{36}$/i.test(i)).slice(0, 200);
  if (!wanted.length) return [];
  await db.updateTable("core_ai_offers")
    .set({ status: "failed", outcome: sql`coalesce(outcome, ${JSON.stringify({ ok: false, message: "Plan stopped. Review the records before making a new plan.", lines: [] })}::jsonb)` } as never)
    .where("user_id", "=", userId).where("id", "in", wanted).where("status", "=", "confirming")
    .where(sql<boolean>`proposal->>'from' = 'script'`)
    .where(sql<boolean>`coalesce(answered_at, made_at) < now() - interval '1 hour'`).execute();
  await recoverPlanLines(db, userId, wanted);
  const rows = await db
    .selectFrom("core_ai_offers")
    .select(["id", "summary", "proposal", "status", "outcome", "made_at"])
    .where("user_id", "=", userId)
    .where("id", "in", wanted)
    .execute();
  return rows.map((r) => ({ ...r, status: r.status as OfferStatus }));
}

/** Claim an open offer for running: the one atomic step that makes two
 *  presses one run. Null when it is not this person's or not open. */
export async function claimOffer(db: Kysely<CoreAiDB>, userId: string, id: string): Promise<OfferState | null> {
  const row = await db
    .updateTable("core_ai_offers")
    .set({ status: "confirming" } as never)
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .where("status", "=", "open")
    .returning(["id", "summary", "proposal", "status", "outcome"])
    .executeTakeFirst();
  return row ? { ...row, status: row.status as OfferStatus } : null;
}

/** Keep a script's plan. In a chat turn it takes the place of an earlier one
 *  from the same turn: a script written again asks for the same changes again. */
export async function keepPlan(db: Kysely<CoreAiDB>, userId: string, turnId: string | null, plan: ScriptPlan, orgId?: string): Promise<string> {
  if (turnId) {
    await db
      .updateTable("core_ai_offers")
      .set({ status: "replaced", answered_at: sql`now()` } as never)
      .where("user_id", "=", userId)
      .where("turn_id", "=", turnId)
      .where("status", "=", "open")
      .where(sql<boolean>`proposal->>'from' = 'script'`)
      .execute();
  }
  const row = await db
    .insertInto("core_ai_offers")
    .values({ user_id: userId, turn_id: turnId, summary: plan.title, proposal: JSON.stringify(plan) })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (orgId) await notifyPlan(orgId, userId, row.id);
  return row.id;
}

/** Claim a script's plan for applying: claimOffer, and not one kept past its
 *  day. The same single step answers both, so a plan runs once. */
export async function claimPlan(db: Kysely<CoreAiDB>, userId: string, id: string): Promise<OfferState | null> {
  return db.transaction().execute(async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtext(current_schema()), hashtext('core-ai-plan-claim'))`.execute(tx);
    await tx.updateTable("core_ai_offers").set({ status: "failed" } as never).where("status", "=", "confirming")
      .where(sql<boolean>`proposal->>'from' = 'script'`).where(sql<boolean>`coalesce(answered_at, made_at) < now() - interval '1 hour'`).execute();
    const active = await tx.selectFrom("core_ai_offers").select("id").where("status", "=", "confirming")
      .where(sql<boolean>`proposal->>'from' = 'script'`).where("id", "!=", id).executeTakeFirst();
    if (active) return null;
    const row = await tx
      .updateTable("core_ai_offers")
      .set({ status: "confirming", answered_at: new Date() })
      .where("id", "=", id)
      .where("user_id", "=", userId)
      .where("status", "=", "open")
      .where("made_at", ">", sql<Date>`now() - (${PLAN_KEPT_HOURS} || ' hours')::interval`)
      .returning(["id", "summary", "proposal", "status", "outcome"])
      .executeTakeFirst();
    return row ? { ...row, status: row.status as OfferStatus } : null;
  });
}

export async function failPlan(db: Kysely<CoreAiDB>, userId: string, id: string): Promise<void> {
  await db.updateTable("core_ai_offers").set({ status: "failed", answered_at: new Date() })
    .where("id", "=", id).where("user_id", "=", userId).where("status", "=", "confirming").execute();
}

export async function savePlanProgress(db: Kysely<CoreAiDB>, userId: string, id: string, lines: LineOutcome[]): Promise<void> {
  const result = await db.updateTable("core_ai_offers")
    .set({ outcome: JSON.stringify({ ok: lines.some((l) => l.state === "done"), message: "Plan progress saved. Review completed lines before making a new plan.", lines }), answered_at: new Date() } as never)
    .where("id", "=", id).where("user_id", "=", userId).where("status", "=", "confirming")
    .executeTakeFirst();
  if (!Number(result.numUpdatedRows)) throw new Error("Plan progress could not be saved.");
}

/** Why a script's plan cannot be applied now. One still open is only refused
 *  for its age. */
export function planRefusedSentence(status: OfferStatus): string {
  return status === "open" ? "That plan is more than a day old, so it is not used any more. Ask again." : offerAnsweredSentence(status);
}

/** What became of a claimed or open offer. */
export async function answerOffer(
  db: Kysely<CoreAiDB>,
  userId: string,
  id: string,
  status: Exclude<OfferStatus, "open" | "confirming">,
  outcome: unknown,
  from: OfferStatus[] = ["confirming"],
): Promise<boolean> {
  const r = await db
    .updateTable("core_ai_offers")
    .set({ status, outcome: outcome === undefined ? null : JSON.stringify(outcome), answered_at: new Date() } as never)
    .where("id", "=", id)
    .where("user_id", "=", userId)
    .where("status", "in", from)
    .executeTakeFirst();
  return Number(r.numUpdatedRows ?? 0) > 0;
}

/** Offers older than the keep window go. Called beside the turn sweep. */
export async function sweepOffers(db: Kysely<CoreAiDB>): Promise<void> {
  await db.deleteFrom("core_ai_plan_lines").where("offer_id", "in", db.selectFrom("core_ai_offers").select("id")
    .where("made_at", "<", sql<Date>`now() - (${OFFER_KEEP_DAYS} || ' days')::interval`)).execute();
  await db
    .deleteFrom("core_ai_offers")
    .where("made_at", "<", sql<Date>`now() - (${OFFER_KEEP_DAYS} || ' days')::interval`)
    .execute();
}

/** The person's conversation, as the panel keeps it (its own shape). */
export async function readConversation(db: Kysely<CoreAiDB>, userId: string): Promise<{ messages: unknown[]; updated_at: string } | null> {
  const row = await db.selectFrom("core_ai_conversations").select(["messages", "updated_at"]).where("user_id", "=", userId).executeTakeFirst();
  if (!row) return null;
  const messages = typeof row.messages === "string" ? JSON.parse(row.messages) : row.messages;
  return { messages: Array.isArray(messages) ? messages : [], updated_at: new Date(row.updated_at).toISOString() };
}

export async function writeConversation(db: Kysely<CoreAiDB>, userId: string, messages: unknown[], expectedAt: string | null): Promise<string | null> {
  const now = new Date(Math.max(Date.now(), expectedAt ? Date.parse(expectedAt) + 1 : 0));
  return db.transaction().execute(async (tx) => {
    const values = { messages: JSON.stringify(messages), updated_at: now };
    const saved = expectedAt === null
      ? await tx.insertInto("core_ai_conversations").values({ user_id: userId, ...values })
        .onConflict((oc) => oc.column("user_id").doNothing()).returning("updated_at").executeTakeFirst()
      : await tx.updateTable("core_ai_conversations").set(values)
        .where("user_id", "=", userId).where("updated_at", "=", new Date(expectedAt))
        .returning("updated_at").executeTakeFirst();
    if (!saved) return null;
    // Delivery is durable only when the conversation and its Undo handles are kept together.
    const ids: string[] = [];
    const add = (value: unknown) => { if (typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value)) ids.push(value); };
    for (const value of messages) {
      if (!value || typeof value !== "object") continue;
      const message = value as Record<string, unknown>;
      if (!message.commandPending) add(message.commandRunId);
      if (message.sections && typeof message.sections === "object") {
        for (const section of Object.values(message.sections)) {
          if (section && typeof section === "object" && !(section as Record<string, unknown>).pending) add((section as Record<string, unknown>).commandRunId);
        }
      }
    }
    if (ids.length) await tx.updateTable("core_ai_command_runs").set({ delivered_at: now })
      .where("id", "in", ids).where("user_id", "=", userId).where("status", "=", "done").execute();
    return now.toISOString();
  });
}

/** Why an offer cannot be confirmed now, in a sentence. */
export function offerAnsweredSentence(status: OfferStatus): string {
  switch (status) {
    case "confirmed":
      return "That was already confirmed.";
    case "confirming":
      return "That is being done already.";
    case "cancelled":
      return "That was cancelled. Ask again if you still want it.";
    case "replaced":
      return "A newer plan replaced that one.";
    case "failed":
      return "That was tried and did not go through. Ask again.";
    default:
      return "That cannot be confirmed now.";
  }
}

export async function listPlans(db: Kysely<CoreAiDB>, userId: string) {
  const rows = await db.selectFrom("core_ai_offers").select("id").where("user_id", "=", userId)
    .where(sql<boolean>`proposal->>'from' = 'script'`).orderBy("made_at", "desc").limit(100).execute();
  const offers = await readOffers(db, userId, rows.map((r) => r.id));
  return offers.filter((o) => isScriptPlan(o.proposal)).map((o) => ({ id: o.id, summary: o.summary, status: o.status, expires_at: (o.proposal as ScriptPlan).expires_at }));
}

async function notifyPlan(orgId: string, userId: string, id: string): Promise<void> {
  const link = await platform().entities.recordAddressForEntity(orgId, "core-ai:plan", id);
  if (!link) return;
  await platform().notifications.dispatch({ orgId, userId, module: "core-ai", eventType: "core-ai.plan_waiting",
    message: "An assistant proposed a plan. Review its changes before agreeing.",
    link_url: link, idempotencyKey: `script-plan:${id}` }).catch(() => undefined);
}

export async function startPlanLine(db: Kysely<CoreAiDB>, userId: string, offerId: string, line: import("@cobblr/platform-contract/script-plan").PlanLine): Promise<boolean> {
  return db.transaction().execute(async (tx) => {
    // Only the claim holds a lock. No tool or module executes on this connection.
    await sql`select pg_advisory_xact_lock(hashtext(current_schema()), hashtext('core-ai-plan-claim'))`.execute(tx);
    const active = await tx.selectFrom("core_ai_plan_lines").innerJoin("core_ai_offers", "core_ai_offers.id", "core_ai_plan_lines.offer_id")
      .select("offer_id").where("core_ai_plan_lines.outcome", "is", null).where("core_ai_offers.status", "=", "confirming").executeTakeFirst();
    if (active) return false;
    const row = await tx.insertInto("core_ai_plan_lines")
      .values({ offer_id: offerId, user_id: userId, line: line.line, seen: JSON.stringify(line.on ?? []), outcome: null })
      .onConflict((oc) => oc.columns(["offer_id", "line"]).doNothing()).returning("line").executeTakeFirst();
    return !!row;
  });
}

export async function finishPlanLine(db: Kysely<CoreAiDB>, userId: string, offerId: string, line: number, outcome: LineOutcome): Promise<void> {
  await db.updateTable("core_ai_plan_lines").set({ outcome: JSON.stringify(outcome) })
    .where("offer_id", "=", offerId).where("user_id", "=", userId).where("line", "=", line).where("outcome", "is", null).execute();
}

async function recoverPlanLines(db: Kysely<CoreAiDB>, userId: string, ids: string[]): Promise<void> {
  const stopped = await db.selectFrom("core_ai_offers").select(["id", "proposal", "outcome"])
    .where("user_id", "=", userId).where("id", "in", ids).where("status", "in", ["failed", "confirmed"]).execute();
  for (const offer of stopped) {
    if (!isScriptPlan(offer.proposal)) continue;
    const journals = await db.selectFrom("core_ai_plan_lines").selectAll().where("offer_id", "=", offer.id).where("user_id", "=", userId).execute();
    if (!journals.length) continue;
    const saved = (offer.outcome as { lines?: LineOutcome[] } | null)?.lines ?? [];
    const lines = new Map(saved.map((l) => [l.line, l]));
    for (const journal of journals) {
      const step = offer.proposal.steps.find((s) => s.line === journal.line);
      if (!step) continue;
      let result = journal.outcome as LineOutcome | null;
      if (!result || (result.state === "not-done" && result.said.includes("not known whether"))) {
        const write = await db.selectFrom("core_ai_chat_writes").selectAll().where("plan_offer_id", "=", offer.id).where("plan_line", "=", journal.line).where("plan_part", "=", 0).where("user_id", "=", userId).executeTakeFirst();
        result = { line: step.line, heading: step.heading, summary: step.summary,
          state: write ? "done" : "not-done",
          said: write ? "The saved receipt records this change. Review its record before continuing." : "It is not known whether this was done. This line was not run again. Review the record and decide.",
          ...(write ? { ledger_id: write.id, undoable: true } : {}) };
        const payload = write?.payload as { via?: string; filed?: Array<{ item_id: string; name: string }> } | null;
        if (payload?.via === "file_inbox" && payload.filed?.length) result.parts = await keepFiledReceipts(db, userId, offer.id, step.line, payload.filed);
        const parts = await db.selectFrom("core_ai_chat_writes").select(["id", "entity_label"]).where("plan_offer_id", "=", offer.id).where("plan_line", "=", journal.line).where("plan_part", ">", 0).where("user_id", "=", userId).orderBy("plan_part").execute();
        if (parts.length && !result.parts) result.parts = parts.map((p) => ({ summary: p.entity_label, ledger_id: p.id, undoable: true }));
        await finishPlanLine(db, userId, offer.id, step.line, result);
      }
      lines.set(step.line, result);
    }
    await db.updateTable("core_ai_offers").set({ outcome: JSON.stringify({ ...(offer.outcome as Record<string, unknown> | null), ok: [...lines.values()].some((l) => l.state === "done"), text: outcomeText([...lines.values()].sort((a, b) => a.line - b.line), true), lines: [...lines.values()].sort((a, b) => a.line - b.line) }) as never })
      .where("id", "=", offer.id).where("user_id", "=", userId).execute();
  }
}
