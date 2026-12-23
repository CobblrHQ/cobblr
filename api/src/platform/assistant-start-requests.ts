// A start an assistant was refused leaves a confirm its owner can tap (#9928).
//
// An assistant with no way to show a confirmation is refused a physical
// action with `needs_a_person` (ai-action-door.ts). For the one action an
// owner may unlock (starting a print) that refusal used to end there: the
// owner found no request and no notification, and had to ask for it again in
// the app. Now the refusal leaves a row, tells the owner on a high-priority
// card with Start and Don't start, and shows the same request in the
// dashboard's Needs you list, for thirty minutes.
//
// Start runs the action as the owner, under their own permissions. Nothing
// else can answer it: every entry point asks isAPersonsOwnAnswer first (their
// own signed-in session, never an assistant door, an API token or the api
// calling itself on an assistant's behalf), so an assistant cannot approve
// its own request. It runs once. A start the printer or Cobblr refused before
// sending (busy, bed not clear, firmware lock) leaves the request waiting with
// the reason, because nothing was spent; one whose outcome is not known is
// spent. The printer is read again by the action itself at that moment, never
// from what it looked like when the assistant asked.

import { isAPersonsOwnAnswer } from "@cobblr/platform-contract/person-door";
import { platform } from "@cobblr/platform-contract";
import { normaliseActionResult } from "@cobblr/platform-contract/action-result";
import { isPhysicalEffect } from "@cobblr/platform-contract/service-consent";
import { BED_REQUEST_TTL_MS, bedRequestWaitingSentence, START_REQUEST_ID_MAX, START_REQUEST_NEEDS_WORDS, START_REQUEST_TTL_MS, START_WORDS_MAX, startRequestWaitingUntil } from "@cobblr/platform-contract/assistant-start";
import { meta } from "../db/meta.js";
import { START_REQUESTED_EVENT, settleCard as settleNotice, tellTheOwner } from "./assistant-request-notices.js";
import * as activity from "./activity.js";
import { connectionName, connectionOfToken, type Connection } from "./assistant-start.js";
import { permissionRefusal } from "./may-invoke.js";
import { alreadyDecided } from "./request-closing.js";

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export { START_REQUESTED_EVENT };

export interface StartRequestRow {
  id: string;
  org_id: string;
  user_id: string;
  connection_name: string;
  action_id: string;
  args: unknown;
  printer: string;
  file: string;
  words: string | null;
  status: "waiting" | "started" | "declined" | "expired" | "failed";
  outcome: string | null;
  notification_id: string | null;
  asker_request_id: string | null;
  kind: "start" | "bed";
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
}

/** What the answer path leans on, replaceable so a test never reaches a printer. */
export interface StartRequestDeps {
  now: () => Date;
  /** Is this the person's own signed-in answer? */
  person: () => Promise<boolean>;
  /** The sentence for why this person may not run the action, or null. */
  mayRun: (row: StartRequestRow, userId: string) => Promise<string | null>;
  /** Run the action as the person; its answer, as the action gave it. */
  run: (row: StartRequestRow, userId: string) => Promise<unknown>;
}

async function roleOf(orgId: string, userId: string): Promise<string | null> {
  const m = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).executeTakeFirst();
  return m?.role ?? null;
}

export const realDeps: StartRequestDeps = {
  now: () => new Date(),
  person: () => isAPersonsOwnAnswer({}),
  mayRun: async (row, userId) => {
    const role = await roleOf(row.org_id, userId);
    if (!role) return "You are not a member of that workspace any more.";
    const refused = await permissionRefusal({ orgId: row.org_id, userId, role }, row.action_id, { args: row.args as Record<string, unknown> });
    if (!refused) return null;
    return text((refused.body.error as { message?: unknown }).message) || "You may not start a print here.";
  },
  run: async (row, userId) => {
    // A press on a bed card IS the person saying the bed is clear: the action records their clear (as them) and starts this file.
    const args = { ...((row.args ?? {}) as Record<string, unknown>), ...(row.kind === "bed" ? { bed_clear: true } : {}) };
    return platform().actions.invoke(row.action_id, {
      orgId: row.org_id,
      userId,
      scope: "workspace",
      event: {
        name: null,
        payload: args,
        actor: { user_id: userId, display_name: null, auth_method: "session" },
        timestamp: new Date().toISOString(),
        trigger_type: "user-invoked",
      },
      args,
    });
  },
};

// ── leaving the request ──────────────────────────────────────────────────

export interface LeftRequest {
  id: string;
  stillWaiting: boolean;
  expiresAt: string;
}

/** The refusal stands and nothing is asked of the owner: the call quoted none of their words. */
export interface NeedsWords {
  needsWords: true;
}

/** The door's half: an assistant was refused a start it may not run unconfirmed.
 *  Only when the call carried the owner's quoted words does it leave a request
 *  (one per printer: the same printer again, or the same request_id, finds the
 *  one already waiting) and ask the owner; without words it says how to ask.
 *  Null when nothing is left: not an assistant door for MCP, not
 *  an action an owner may unlock, no printer or file named, or the person
 *  could not run it themselves anyway. Never throws: the refusal stands. */
export async function leaveStartRequest(
  asker: { orgId: string; userId: string; role: string; aiDoor?: string | null; apiTokenId?: string | null },
  safety: { id: string; effect: string | null; ownerMayAllow: string | null } | null,
  args: Record<string, unknown> | null,
  authorization: { words?: unknown; request_id?: unknown } | null | undefined,
  deps: StartRequestDeps = realDeps,
): Promise<LeftRequest | NeedsWords | null> {
  try {
    if (asker.aiDoor !== "mcp" || !safety?.ownerMayAllow || !isPhysicalEffect(safety.effect)) return null;
    const printer = text(args?.device);
    const file = text(args?.file);
    if (!printer || !file) return null;
    const call = { device: printer, file, ...(text(args?.connection) ? { connection: text(args?.connection) } : {}) };
    const placeholder = { org_id: asker.orgId, action_id: safety.id, args: call } as StartRequestRow;
    if (await deps.mayRun(placeholder, asker.userId)) return null;
    const words = text(authorization?.words).slice(0, START_WORDS_MAX);
    if (!words) return { needsWords: true };
    const askerRequestId = text(authorization?.request_id).slice(0, START_REQUEST_ID_MAX) || null;

    const conn: Connection | null = await connectionOfToken(asker.apiTokenId);
    const now = deps.now();
    const open = await meta
      .selectFrom("assistant_start_requests")
      .select(["id", "expires_at"])
      .where("org_id", "=", asker.orgId)
      .where("user_id", "=", asker.userId)
      .where("status", "=", "waiting")
      .where("expires_at", ">", now)
      .where("action_id", "=", safety.id)
      .where((eb) => {
        const same = eb.and([eb("printer", "=", printer), eb("file", "=", file)]);
        return askerRequestId ? eb.or([same, eb("asker_request_id", "=", askerRequestId)]) : same;
      })
      .$call((q) => (conn ? q.where("connection_id", "=", conn.id) : q.where("connection_id", "is", null)))
      .orderBy("created_at", "asc")
      .executeTakeFirst();
    if (open) return { id: open.id, stillWaiting: true, expiresAt: new Date(open.expires_at).toISOString() };

    const name = conn ? await connectionName(conn).catch(() => "An AI assistant") : "An AI assistant";
    const expiresAt = new Date(now.getTime() + START_REQUEST_TTL_MS);
    const row = await meta
      .insertInto("assistant_start_requests")
      .values({
        org_id: asker.orgId,
        user_id: asker.userId,
        connection_kind: conn?.kind ?? null,
        connection_id: conn?.id ?? null,
        connection_name: name,
        action_id: safety.id,
        args: JSON.stringify(call),
        printer,
        file,
        words,
        asker_request_id: askerRequestId,
        outcome: null,
        notification_id: null,
        expires_at: expiresAt,
        decided_at: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await closeStartCards({ orgId: asker.orgId, userId: asker.userId, actionId: safety.id, printer, exceptId: row.id }, `Replaced by a newer request: ${file} on ${printer}. Nothing was started.`);
    await tellTheOwner(asker.orgId, asker.userId, now);
    return { id: row.id, stillWaiting: false, expiresAt: expiresAt.toISOString() };
  } catch (err) {
    console.warn(`[assistant-start-requests] could not leave a request: ${(err as Error).message}`);
    return null;
  }
}

/** A start an assistant made with the owner's words was refused only because
 *  of the bed. Hold it as ONE request with one card, "<printer>: <file> is
 *  ready to print. Is the bed clear?"; a press by the person records their
 *  clear and starts exactly that file, once (#10009). One waiting per printer
 *  and file: the same ask again finds the card already sent, and a newer ask
 *  for the printer replaces an older card. Null when it could not be held:
 *  the refusal then stands as it was. */
export async function leaveBedRequest(
  run: { orgId: string; userId: string; connection: Connection; words: string; requestId: string; file: string; printer: string; device: string; connectionArg: string | null },
  deps: StartRequestDeps = realDeps,
): Promise<LeftRequest | null> {
  try {
    const now = deps.now();
    const expiresAt = new Date(now.getTime() + BED_REQUEST_TTL_MS);
    await meta
      .updateTable("assistant_start_requests")
      .set({ status: "expired", outcome: "This request lapsed after a day, so nothing was started.", decided_at: now })
      .where("org_id", "=", run.orgId).where("user_id", "=", run.userId).where("status", "=", "waiting").where("expires_at", "<=", now)
      .execute();
    const open = await meta
      .selectFrom("assistant_start_requests")
      .select(["id", "expires_at"])
      .where("org_id", "=", run.orgId).where("user_id", "=", run.userId).where("status", "=", "waiting").where("kind", "=", "bed")
      .where("action_id", "=", "digifab:print-from-card").where("printer", "=", run.printer).where("file", "=", run.file)
      .where("connection_id", "=", run.connection.id)
      .executeTakeFirst();
    if (open) return { id: open.id, stillWaiting: true, expiresAt: new Date(open.expires_at).toISOString() };
    const call = { device: run.device, file: run.file, ...(run.connectionArg ? { connection: run.connectionArg } : {}) };
    const row = await meta
      .insertInto("assistant_start_requests")
      .values({
        org_id: run.orgId,
        user_id: run.userId,
        connection_kind: run.connection.kind,
        connection_id: run.connection.id,
        connection_name: await connectionName(run.connection).catch(() => "An AI assistant"),
        action_id: "digifab:print-from-card",
        args: JSON.stringify(call),
        printer: run.printer,
        file: run.file,
        words: run.words.slice(0, START_WORDS_MAX),
        asker_request_id: run.requestId.slice(0, START_REQUEST_ID_MAX) || null,
        kind: "bed",
        outcome: null,
        notification_id: null,
        expires_at: expiresAt,
        decided_at: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await closeStartCards({ orgId: run.orgId, userId: run.userId, actionId: "digifab:print-from-card", printer: run.printer, exceptId: row.id }, `Replaced by a newer request: ${run.file} on ${run.printer}. Nothing was started.`);
    await tellTheOwner(run.orgId, run.userId, now);
    return { id: row.id, stillWaiting: false, expiresAt: expiresAt.toISOString() };
  } catch (err) {
    console.warn(`[assistant-start-requests] could not hold a start for the bed: ${(err as Error).message}`);
    return null;
  }
}

/** What an assistant whose start was held for the bed is told. */
export const bedHeldSentence = (left: LeftRequest) => bedRequestWaitingSentence(left.id, left.stillWaiting);

/** The sentence a refused assistant is given beside its refusal. */
export function refusalWithRequest(refusal: string, left: LeftRequest | NeedsWords): string {
  return "needsWords" in left ? `${refusal} ${START_REQUEST_NEEDS_WORDS}` : `${refusal} ${startRequestWaitingUntil(left.id, left.stillWaiting, left.expiresAt)}`;
}

const settleCard = (row: StartRequestRow) => settleNotice(row.notification_id, row.org_id, row.user_id);

// ── answering it ─────────────────────────────────────────────────────────

export type Answer = { ok: true; message: string } | { ok: false; message: string };

const NOT_A_PERSON = "Only you can answer this, in the app. An assistant cannot start its own request.";
const WAIT_NOTE = "Nothing was started. Ask the assistant again if you still want it.";

const lapsedSentence = (row: StartRequestRow) => `That request lapsed after ${row.kind === "bed" ? "a day" : "30 minutes"}, so nothing was started. Ask the assistant again if you still want it.`;

async function load(id: string, userId: string): Promise<{ row: StartRequestRow } | { refusal: string }> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { refusal: "That request is not here any more." };
  const row = (await meta.selectFrom("assistant_start_requests").selectAll().where("id", "=", id).executeTakeFirst()) as StartRequestRow | undefined;
  if (!row) return { refusal: "That request is not here any more." };
  if (row.user_id !== userId) return { refusal: "Only the person the assistant was working for can answer this." };
  return { row };
}

/** Lapse a request whose time is up, once, and say so. */
async function lapseIfOld(row: StartRequestRow, now: Date): Promise<boolean> {
  if (row.status !== "waiting" || now.getTime() <= new Date(row.expires_at).getTime()) return false;
  const outcome = `This request lapsed after ${row.kind === "bed" ? "a day" : "30 minutes"}, so nothing was started.`;
  await meta.updateTable("assistant_start_requests").set({ status: "expired", outcome, decided_at: now }).where("id", "=", row.id).where("status", "=", "waiting").execute();
  await settleCard(row);
  return true;
}

function alreadyAnswered(row: StartRequestRow): string {
  const at = row.decided_at;
  switch (row.status) {
    case "started": return alreadyDecided(`${row.file} was started on ${row.printer}`, at);
    case "failed": return alreadyDecided("That start was tried and it is not known whether it was sent. Look at the printer", at);
    case "declined": return alreadyDecided("you said not to start it", at);
    case "expired": return alreadyDecided(row.outcome || `That request ran out of time. ${WAIT_NOTE}`, at ?? row.expires_at);
    default: return "That was already answered.";
  }
}

/** Every other waiting copy of the same question (same person, action, printer;
 *  with `file` the same file too) closes with the answer's own words, and its
 *  card is read, so the app and Discord stop offering it (#10008). */
export async function closeStartCards(
  about: { orgId: string; userId: string; actionId: string; printer: string; file?: string; exceptId: string },
  outcome: string,
): Promise<void> {
  const closed = await meta
    .updateTable("assistant_start_requests")
    .set({ status: "expired", outcome, decided_at: new Date() })
    .where("org_id", "=", about.orgId)
    .where("user_id", "=", about.userId)
    .where("action_id", "=", about.actionId)
    .where("printer", "=", about.printer)
    .$call((q) => (about.file ? q.where("file", "=", about.file) : q))
    .where("status", "=", "waiting")
    .where("id", "!=", about.exceptId)
    .returning(["notification_id"])
    .execute();
  const seen = new Set<string>();
  for (const c of closed) {
    if (!c.notification_id || seen.has(c.notification_id)) continue;
    seen.add(c.notification_id);
    await settleNotice(c.notification_id, about.orgId, about.userId);
  }
}

/** Don't start: closes the request. Nothing is sent. */
export async function declineStartRequest(id: string, userId: string, deps: StartRequestDeps = realDeps): Promise<Answer> {
  if (!(await deps.person())) return { ok: false, message: NOT_A_PERSON };
  const got = await load(id, userId);
  if ("refusal" in got) return { ok: false, message: got.refusal };
  const now = deps.now();
  if (await lapseIfOld(got.row, now)) return { ok: false, message: lapsedSentence(got.row) };
  const won = await meta
    .updateTable("assistant_start_requests")
    .set({ status: "declined", decided_at: now, outcome: "declined" })
    .where("id", "=", id)
    .where("status", "=", "waiting")
    .returningAll()
    .executeTakeFirst();
  if (!won) return { ok: false, message: alreadyAnswered((await load(id, userId).then((g) => ("row" in g ? g.row : got.row)))) };
  await settleCard(won as unknown as StartRequestRow);
  await closeStartCards({ orgId: won.org_id, userId, actionId: won.action_id, printer: won.printer, file: won.file, exceptId: id }, `You said not to start ${won.file} on ${won.printer}. Nothing was started.`);
  await log(won as unknown as StartRequestRow, userId, "declined");
  return { ok: true, message: `Not started. ${won.file} stays off ${won.printer}.` };
}

/** Start: run the action as the person, once. */
export async function startStartRequest(id: string, userId: string, deps: StartRequestDeps = realDeps): Promise<Answer> {
  if (!(await deps.person())) return { ok: false, message: NOT_A_PERSON };
  const got = await load(id, userId);
  if ("refusal" in got) return { ok: false, message: got.refusal };
  const now = deps.now();
  if (await lapseIfOld(got.row, now)) return { ok: false, message: lapsedSentence(got.row) };
  if (got.row.status !== "waiting") return { ok: false, message: alreadyAnswered(got.row) };
  const why = await deps.mayRun(got.row, userId);
  if (why) return { ok: false, message: why };

  // Claimed before the printer is touched: of two taps at once only one wins.
  const claimed = await meta
    .updateTable("assistant_start_requests")
    .set({ status: "started", outcome: "starting", decided_at: now })
    .where("id", "=", id)
    .where("status", "=", "waiting")
    .where("expires_at", ">", now)
    .returningAll()
    .executeTakeFirst();
  if (!claimed) return { ok: false, message: "That was already answered, or ran out of time. Nothing more was started." };
  const row = claimed as unknown as StartRequestRow;

  let answer: ReturnType<typeof normaliseActionResult>;
  try {
    answer = normaliseActionResult(await deps.run(row, userId), row.action_id);
  } catch (err) {
    const reason = `It is not known whether the start was sent (${(err as Error).message}). Look at the printer.`;
    await meta.updateTable("assistant_start_requests").set({ status: "failed", outcome: reason.slice(0, 500) }).where("id", "=", id).execute();
    await settleCard(row);
    await log(row, userId, `outcome unknown: ${(err as Error).message}`);
    return { ok: false, message: reason };
  }
  if (answer.ok !== true) {
    // Refused before anything was sent (busy, bed not clear, firmware lock):
    // nothing is spent, so the request waits for another tap.
    const error = text((answer as { error?: unknown }).error) || "The start was not sent.";
    await meta.updateTable("assistant_start_requests").set({ status: "waiting", outcome: `not sent: ${error}`.slice(0, 500), decided_at: null }).where("id", "=", id).where("status", "=", "started").execute();
    await log(row, userId, `not sent: ${error}`);
    return { ok: false, message: `${error} Nothing was started; the request is still waiting.` };
  }
  const summary = text((answer as { summary?: unknown }).summary) || `Start sent for ${row.file}.`;
  await meta.updateTable("assistant_start_requests").set({ outcome: summary.slice(0, 500) }).where("id", "=", id).execute();
  await settleCard(row);
  await closeStartCards({ orgId: row.org_id, userId, actionId: row.action_id, printer: row.printer, file: row.file, exceptId: id }, `${row.file} was already started on ${row.printer} from another copy of this request.`);
  await log(row, userId, "started");
  return { ok: true, message: summary };
}

async function log(row: StartRequestRow, userId: string, outcome: string): Promise<void> {
  await activity
    .log({
      orgId: row.org_id,
      userId,
      action: "assistant_print_start",
      ref: { module: null, entityType: "assistant_print_start", entityId: row.id },
      diff: {
        connection: row.connection_name,
        words_the_assistant_reported: row.words,
        file: row.file,
        printer: row.printer,
        confirmed_by_the_owner: true,
        outcome,
      },
    })
    .catch((err) => console.warn(`[assistant-start-requests] could not log the answer: ${(err as Error).message}`));
}

// ── reading them ─────────────────────────────────────────────────────────

export interface WaitingStart {
  id: string;
  assistant: string;
  printer: string;
  file: string;
  words: string | null;
  expires_at: string;
  note: string | null;
}

/** What waits for this person, oldest first. One whose time is up is lapsed as it is read. */
export async function waitingStartRequests(orgId: string, userId: string, now: Date = new Date()): Promise<WaitingStart[]> {
  const rows = await meta
    .selectFrom("assistant_start_requests")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("user_id", "=", userId)
    .where("status", "=", "waiting")
    .orderBy("created_at", "asc")
    .limit(20)
    .execute();
  const open: WaitingStart[] = [];
  for (const r of rows as unknown as StartRequestRow[]) {
    if (await lapseIfOld(r, now)) continue;
    open.push({
      id: r.id,
      assistant: r.connection_name,
      printer: r.printer,
      file: r.file,
      words: r.words,
      expires_at: new Date(r.expires_at).toISOString(),
      note: r.outcome && r.outcome.startsWith("not sent:") ? r.outcome : null,
    });
  }
  return open;
}

/** The person a request is for: the one who may press its buttons whatever their role. */
export async function startRequestRequester(id: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const row = await meta.selectFrom("assistant_start_requests").select("user_id").where("id", "=", id).executeTakeFirst();
  return row?.user_id ?? null;
}
