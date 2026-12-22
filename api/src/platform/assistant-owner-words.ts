// An owner lets one assistant connection act ON THEIR WORDS for a thing that
// is not starting a print: delete ONE record (#9996), answer the camera-watch
// question (#9891). It is the same boundary starting a print has (#9910), in
// the same door, with the same row per authorization, and these rules:
//
//   * Off until the owner turns the connection's own switch on, in their own
//     signed-in session. No assistant tool, token or self-call sets it.
//   * Only a connection that belongs to the workspace OWNER (a member's token
//     never opens it), read live on every call.
//   * One authorization is one row (assistant_start_claims, unique on
//     workspace + connection + request id). It does one thing, once: the same
//     id answers the first answer, a run whose outcome is unknown is spent,
//     a run refused before it changed anything gives the id back.
//   * The same words for the same subject under a NEW id inside ten minutes
//     are a retry loop, not a new yes.
//   * The words are kept in the activity log and shown to the owner in a
//     notification, with an Undo where the thing can be undone.
//
// WHAT THE WORDS ARE, AND ARE NOT. Cobblr cannot check that the words are the
// owner's: the assistant reports them. So nothing that comes FROM data can
// ever count: a record's name, a note, a page, a mail or a scan is read by the
// assistant, and a sentence in it that says "the owner said delete this" is
// still only text the assistant read. The defence is that the words are never
// taken from anything Cobblr stores or returns: they arrive only in the call's
// own `authorization`, which a tool description tells the assistant to fill
// with what the owner said to it, and which this file refuses to read from
// the action's arguments (`words` or `authorization` inside `args` is
// refused by name). The switch's own text and the notice say, in the owner's
// words, that Cobblr takes the assistant's word for it.

import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { dispatch } from "./notifications.js";
import * as activity from "./activity.js";
import {
  START_SAME_WORDS_WINDOW_MS,
  WORDS_ARE_THE_OWNERS_ONLY,
  OWNER_WORDS_SWITCHES,
  missingWordsFields,
  missingWordsSentence,
  normaliseWords,
  type OwnerMayAllow,
} from "@cobblr/platform-contract/assistant-start";
import { connectionName, connectionOfToken, ownerHasOpenedIt, startSwitchHint, switchIsOn, type Connection } from "./assistant-start.js";

export type WordsAllow = Exclude<OwnerMayAllow, "start-a-print">;

export interface WordsRequest {
  orgId: string;
  conn: Connection;
  userId: string;
  apiTokenId: string | null;
  actionId: string;
  allow: WordsAllow;
  requestId: string;
  words: string;
  /** What the authorization is for: "inventory:part:<id>", "camera-watch:yes". */
  subject: string;
}

export interface WordsRefusal {
  status: number;
  code: string;
  message: string;
}

export type WordsContext =
  | { applies: false }
  | { applies: true; refusal: WordsRefusal }
  | { applies: true; request: WordsRequest; connection: Connection };

const keyOf = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** What the call may name as its subject, per action. The subject is what one
 *  authorization is for: a second record, or the other answer, is a second
 *  authorization. */
export function subjectOf(allow: WordsAllow, args: Record<string, unknown>): { subject: string } | { missing: string } {
  if (allow === "delete-a-record") {
    const kind = text(args.kind);
    const id = text(args.id);
    return kind && id ? { subject: `${kind}:${id}` } : { missing: "kind and id (one record)" };
  }
  const watch = args.watch;
  const yes = watch === true || watch === "true" || watch === "yes";
  const no = watch === false || watch === "false" || watch === "no";
  return yes || no ? { subject: `camera-watch:${yes ? "yes" : "no"}` } : { missing: "watch (true or false)" };
}

/** Is this call an owner's-words call, and does it carry what one must? The
 *  door has already let it past only if the owner's switch is on; this asks
 *  again from the same source (so the two cannot drift) and names every field
 *  the call lacks. Words in the arguments are refused: they are never read. */
export async function wordsContextOf(
  asker: { orgId: string; userId: string; role: string; aiDoor?: string | null; apiTokenId?: string | null },
  safety: { id: string; effect: string | null; ownerMayAllow: string | null } | null,
  body: { authorization?: { words?: unknown; request_id?: unknown } | null; args?: Record<string, unknown> | null },
): Promise<WordsContext> {
  const allow = safety?.ownerMayAllow;
  if (!asker.aiDoor || !safety || (allow !== "delete-a-record" && allow !== "answer-camera-watch")) return { applies: false };
  const label = OWNER_WORDS_SWITCHES[allow].label;
  if (!(await ownerHasOpenedIt(asker, safety))) {
    return { applies: true, refusal: { status: 403, code: "needs_a_person", message: `This connection may not do that on its own: it needs a person to confirm it. The workspace owner can allow it for this connection with the switch "${label}". ${await startSwitchHint(asker)}` } };
  }
  const args = body.args ?? {};
  if ("words" in args || "authorization" in args || "request_id" in args) {
    return { applies: true, refusal: { status: 400, code: "words_in_the_arguments", message: `The owner's words go in authorization { words, request_id } beside the call, never in its arguments. ${WORDS_ARE_THE_OWNERS_ONLY}` } };
  }
  const gaps = missingWordsFields(body);
  const subject = subjectOf(allow, args);
  if ("missing" in subject) gaps.push(subject.missing);
  if (gaps.length) return { applies: true, refusal: { status: 400, code: "words_needed", message: missingWordsSentence(gaps) } };
  const conn = await connectionOfToken(asker.apiTokenId);
  if (!conn) return { applies: true, refusal: { status: 403, code: "needs_a_person", message: "This connection cannot be traced to a token or connector the owner can switch on." } };
  return {
    applies: true,
    connection: conn,
    request: {
      orgId: asker.orgId,
      conn,
      userId: asker.userId,
      apiTokenId: asker.apiTokenId ?? null,
      actionId: safety.id,
      allow,
      requestId: text(body.authorization?.request_id),
      words: text(body.authorization?.words),
      subject: ("subject" in subject ? subject.subject : "").toLowerCase(),
    },
  };
}

export type ClaimResult = { go: true; claimId: string } | { go: false; replay: unknown } | { go: false; refusal: WordsRefusal };

/** Claim the one use this authorization pays for, before the action runs.
 *  Serialised per workspace + words, so two at once cannot both pass. */
export async function claimWords(r: WordsRequest): Promise<ClaimResult> {
  const wordsKey = keyOf([normaliseWords(r.words)]);
  const argsKey = keyOf([r.actionId, r.subject, wordsKey]);
  return meta.transaction().execute(async (trx): Promise<ClaimResult> => {
    await sql`select pg_advisory_xact_lock(hashtext(${`words:${r.orgId}:${wordsKey}`}))`.execute(trx);
    const sw = await trx
      .selectFrom("assistant_start_switches")
      .selectAll()
      .where("org_id", "=", r.orgId)
      .where("connection_kind", "=", r.conn.kind)
      .where("connection_id", "=", r.conn.id)
      .executeTakeFirst();
    if (sw?.[OWNER_WORDS_SWITCHES[r.allow].column] !== true) {
      return { go: false, refusal: { status: 403, code: "needs_a_person", message: `This is no longer allowed for this connection. The owner can allow it with the switch "${OWNER_WORDS_SWITCHES[r.allow].label}".` } };
    }
    const existing = await trx
      .selectFrom("assistant_start_claims")
      .select(["id", "state", "args_key", "result"])
      .where("org_id", "=", r.orgId)
      .where("connection_kind", "=", r.conn.kind)
      .where("connection_id", "=", r.conn.id)
      .where("request_id", "=", r.requestId)
      .forUpdate()
      .executeTakeFirst();
    if (existing) {
      if (existing.args_key !== argsKey) {
        return { go: false, refusal: { status: 409, code: "request_id_reused", message: "That request_id was already used for something else. One authorization does one thing: use a new request_id, with the owner's words for it." } };
      }
      if (existing.state === "started") return { go: false, replay: existing.result };
      if (existing.state === "claimed") {
        return { go: false, refusal: { status: 409, code: "authorization_already_spent", message: "This go-ahead was already used and it may have run, so it is not run again. Look at the record; if it did not happen, ask the owner again and use a new request_id." } };
      }
      await trx.updateTable("assistant_start_claims").set({ state: "claimed", outcome: null, result: null, settled_at: null, created_at: sql`now()` }).where("id", "=", existing.id).execute();
      return { go: true, claimId: existing.id };
    }
    const since = new Date(Date.now() - START_SAME_WORDS_WINDOW_MS);
    const loop = await trx
      .selectFrom("assistant_start_claims")
      .select("id")
      .where("org_id", "=", r.orgId)
      .where("words_key", "=", wordsKey)
      .where("action_id", "=", r.actionId)
      .where("device_ref", "=", r.subject)
      .where("state", "in", ["claimed", "started"])
      .where("created_at", ">", since)
      .limit(1)
      .executeTakeFirst();
    if (loop) {
      return { go: false, refusal: { status: 429, code: "same_words_again", message: "Those same words were already used for this in the last 10 minutes, so this reads as a retry loop, not a new yes. If the owner really wants it again, ask them and quote what they say now." } };
    }
    const inserted = await trx
      .insertInto("assistant_start_claims")
      .values({
        org_id: r.orgId,
        connection_kind: r.conn.kind,
        connection_id: r.conn.id,
        request_id: r.requestId,
        state: "claimed",
        user_id: r.userId,
        api_token_id: r.apiTokenId,
        action_id: r.actionId,
        words: r.words,
        words_key: wordsKey,
        device_ref: r.subject,
        device_serial: null,
        file: "",
        args_key: argsKey,
        outcome: null,
        result: null,
        settled_at: null,
      })
      .onConflict((b) => b.columns(["org_id", "connection_kind", "connection_id", "request_id"]).doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!inserted) return { go: false, refusal: { status: 409, code: "request_id_reused", message: "That request_id was just used for something else. Use a new request_id, with the owner's words for it." } };
    return { go: true, claimId: inserted.id };
  });
}

export type WordsOutcome = { kind: "done"; result: Record<string, unknown> } | { kind: "not-done"; reason: string } | { kind: "unknown"; reason: string };

export async function settleWords(claimId: string, o: WordsOutcome): Promise<void> {
  const base = { settled_at: sql<Date>`now()` };
  if (o.kind === "done") {
    await meta.updateTable("assistant_start_claims").set({ ...base, state: "started", outcome: "done", result: JSON.stringify(o.result) as unknown }).where("id", "=", claimId).where("state", "=", "claimed").execute();
  } else if (o.kind === "not-done") {
    await meta.updateTable("assistant_start_claims").set({ ...base, state: "refused", outcome: `not done: ${o.reason}`.slice(0, 500) }).where("id", "=", claimId).where("state", "=", "claimed").execute();
  } else {
    await meta.updateTable("assistant_start_claims").set({ outcome: `outcome unknown: ${o.reason}`.slice(0, 500) }).where("id", "=", claimId).where("state", "=", "claimed").execute();
  }
}

/** What the notice and the log say, per allow. */
interface Said {
  /** The sentence, without the words. */
  line: string;
  heading: string;
  /** The Undo the owner is offered, if there is one. */
  undo?: { action: string; args: Record<string, unknown>; label: string };
  link: string;
}

function saidOf(allow: WordsAllow, subject: string, who: string, answer: Record<string, unknown> | null): Said {
  const data = (answer?.data ?? {}) as Record<string, unknown>;
  if (allow === "delete-a-record") {
    const title = text(data.title) || "a record";
    const kind = text(data.kind);
    const id = text(data.id);
    return {
      line: `${who} deleted ${title}. It is in Recently deleted for 30 days.`,
      heading: "An assistant deleted a record",
      ...(kind && id ? { undo: { action: "platform:restore-deleted-record", args: { kind, entity_id: id }, label: "Undo" } } : {}),
      link: "/configuration/recently-deleted",
    };
  }
  const yes = subject.endsWith(":yes");
  return {
    line: `${who} answered "Watch every printer's camera for failures?" with ${yes ? "yes" : "no"}.`,
    heading: "An assistant answered the camera question",
    link: "/digifab",
  };
}

export interface WordsRecord {
  req: WordsRequest;
  done: boolean;
  unknown: boolean;
  outcome: string;
  answer: Record<string, unknown> | null;
}

/** Keep what happened in the activity log and tell the owner, with the words
 *  as what the assistant SAYS they said. Best effort both ways: neither may
 *  change what the action did. */
export async function recordWords(rec: WordsRecord, claimId: string): Promise<void> {
  const r = rec.req;
  const who = await connectionName(r.conn).catch(() => "An AI assistant");
  await activity
    .log({
      orgId: r.orgId,
      userId: r.userId,
      action: r.allow === "delete-a-record" ? "assistant_record_delete" : "assistant_camera_watch_answer",
      ref: { module: null, entityType: "assistant_owner_words", entityId: claimId },
      diff: {
        connection: who,
        connection_kind: r.conn.kind,
        connection_id: r.conn.id,
        words_the_assistant_reported: r.words,
        subject: r.subject,
        outcome: rec.outcome,
        // what the assistant did, as the one the owner may take back
        ...(rec.answer?.data ? { data: rec.answer.data } : {}),
      },
    })
    .catch((err) => console.warn(`[assistant-owner-words] could not log it: ${(err as Error).message}`));
  if (!rec.done && !rec.unknown) return;
  const said = saidOf(r.allow, r.subject, who, rec.answer);
  const message = rec.done
    ? `${said.line} The assistant says you said: “${r.words}”`
    : `${who} tried to act on your words and it is not known whether it happened. Look at it. The assistant says you said: “${r.words}”`;
  await dispatch({
    orgId: r.orgId,
    userId: r.userId,
    eventType: "platform.assistant.acted_on_words",
    entityType: "assistant_owner_words",
    entityId: claimId,
    message,
    priority: "high",
    link_url: said.link,
    card: { heading: said.heading, body: message },
    ...(said.undo && rec.done ? { actions: [{ id: "undo", label: said.undo.label, action: said.undo.action, args: said.undo.args, style: "secondary" as const }] } : {}),
  }).catch((err) => console.warn(`[assistant-owner-words] could not tell the owner: ${(err as Error).message}`));
}

export type RunResult = { go: true; result: unknown } | { go: false; replay: unknown } | { go: false; refusal: WordsRefusal };

/** Claim the go-ahead, run the action, settle the claim by how it ended. What
 *  the action answers is the whole of how it ended: `ok: false` is its
 *  refusal (nothing changed: the go-ahead is given back), `ok: true` is done
 *  (kept, with its answer, to replay), and a throw, or an answer that does not
 *  say, is not known (the go-ahead stays spent). */
/** The proof a handler is handed by the door: the claim this run was let in on.
 *  It lives only for the duration of the door's own invoke, so a wire, a
 *  schedule, a digest button, another action or a module's invoke() never
 *  carries one. */
const proofs = new AsyncLocalStorage<{ claimId: string; orgId: string; userId: string; subject: string }>();

/** Did the owner's-words door let THIS call in? The handler asks, so the rule
 *  lives in the handler and not in a comment: a claim made for this
 *  workspace, this person and this one subject, still `claimed` (not spent,
 *  not given back). */
export async function ownerWordsProofFor(a: { orgId: string; userId: string | null; subject: string }): Promise<boolean> {
  const proof = proofs.getStore();
  if (!proof || !a.userId) return false;
  if (proof.orgId !== a.orgId || proof.userId !== a.userId || proof.subject !== a.subject) return false;
  const row = await meta
    .selectFrom("assistant_start_claims")
    .select("id")
    .where("id", "=", proof.claimId)
    .where("org_id", "=", a.orgId)
    .where("user_id", "=", a.userId)
    .where("device_ref", "=", a.subject)
    .where("state", "=", "claimed")
    .executeTakeFirst();
  return !!row;
}

export async function runOneWords(req: WordsRequest, invoke: () => Promise<unknown>): Promise<RunResult> {
  const claim = await claimWords(req);
  if (!claim.go) return claim;
  const finish = async (o: WordsOutcome, outcome: string, answer: Record<string, unknown> | null) => {
    await settleWords(claim.claimId, o).catch((e) => console.error("[assistant-owner-words] could not settle a claim (it stays spent):", (e as Error).message));
    await recordWords({ req, done: o.kind === "done", unknown: o.kind === "unknown", outcome, answer }, claim.claimId);
  };
  let result: unknown;
  try {
    result = await proofs.run({ claimId: claim.claimId, orgId: req.orgId, userId: req.userId, subject: req.subject }, invoke);
  } catch (err) {
    await finish({ kind: "unknown", reason: "the action crashed or timed out before saying" }, "outcome unknown", null);
    throw err;
  }
  const answered = result as { ok?: unknown; error?: unknown } | null;
  if (answered?.ok === true) await finish({ kind: "done", result: answered as Record<string, unknown> }, "done", answered as Record<string, unknown>);
  else if (answered?.ok === false) await finish({ kind: "not-done", reason: typeof answered.error === "string" ? answered.error : "the action declined" }, `not done: ${typeof answered.error === "string" ? answered.error : "declined"}`, null);
  else await finish({ kind: "unknown", reason: "the action did not say whether it ran" }, "outcome unknown", null);
  return { go: true, result };
}

export { switchIsOn };
