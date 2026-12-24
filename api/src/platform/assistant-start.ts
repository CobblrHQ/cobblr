// An owner lets one assistant connection start a print (#9910).
//
// Everything that decides whether an assistant may start a machine sits in
// this file or is called from the invoke route and the door (may-invoke.ts):
//
//   the switch     assistant_start_switches, one per connection and workspace,
//                  read live on every call, so turning it off stops the next
//                  call. A connection is an API token or a connector signed in
//                  with OAuth; a token made with another token follows the one
//                  that made it.
//   the claim      assistant_start_claims, one owner go-ahead for one start,
//                  unique on workspace + connection + request id and taken
//                  BEFORE the driver is called.
//
// The refusals a start already had (a held machine, a busy printer, the
// firmware lock, a finished print with no bed-clear) stay in the action's own
// handler and run unchanged: the switch skips only the confirm.

import { createHash } from "node:crypto";
import { requireAPerson } from "@cobblr/platform-contract/person-door";
import { isPhysicalEffect } from "@cobblr/platform-contract/service-consent";
import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { dispatch } from "./notifications.js";
import * as activity from "./activity.js";
import {
  OWNER_WORDS_SWITCHES,
  type OwnerWordsColumn,
  isOwnerMayAllow,
  type OwnerMayAllow,
  START_SAME_WORDS_WINDOW_MS,
  START_SWITCH_WHERE,
  missingStartFields,
  missingStartSentence,
  normaliseWords,
} from "@cobblr/platform-contract/assistant-start";
import { ownersSwitchMayOpenFor } from "@cobblr/platform-contract/ai-door";

export type ConnectionKind = "token" | "grant";
export interface Connection {
  kind: ConnectionKind;
  id: string;
}

const MAX_LINEAGE = 8;

/** The connection an API token stands for: the token that started its line,
 *  or the OAuth sign-in that line was issued for. Null for a token whose line
 *  cannot be followed to its start (read as off). */
export async function connectionOfToken(apiTokenId: string | null | undefined): Promise<Connection | null> {
  let id = apiTokenId ?? null;
  for (let depth = 0; id && depth <= MAX_LINEAGE; depth++) {
    const row = await meta.selectFrom("api_tokens").select(["id", "parent_token_id", "grant_id"]).where("id", "=", id).executeTakeFirst();
    if (!row) return null;
    if (!row.parent_token_id) return row.grant_id ? { kind: "grant", id: row.grant_id } : { kind: "token", id: row.id };
    id = row.parent_token_id;
  }
  return null;
}

/** Whether the owner has switched starting a print on for this connection in
 *  this workspace. Read from the database on every call, never cached. */
export async function startSwitchIsOn(orgId: string, conn: Connection): Promise<boolean> {
  return switchIsOn(orgId, conn, "start-a-print");
}

/** The same read for any of the owner's switches (one column each). */
export async function switchIsOn(orgId: string, conn: Connection, allow: OwnerMayAllow): Promise<boolean> {
  const row = await meta
    .selectFrom("assistant_start_switches")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("connection_kind", "=", conn.kind)
    .where("connection_id", "=", conn.id)
    .executeTakeFirst();
  return row?.[OWNER_WORDS_SWITCHES[allow].column] === true;
}

/** What the door asks: may THIS call, from this session, skip the confirm for
 *  an action that declares `ownerMayAllow`? Every condition is a refusal if
 *  false: an MCP door with an API token behind it, the workspace owner behind
 *  the token, the action declaring the one value and also being physical, and
 *  the switch on for the connection. */
export async function ownerHasOpenedIt(
  asker: { orgId: string; role: string; aiDoor?: string | null; apiTokenId?: string | null },
  action: { effect: string | null; ownerMayAllow: string | null },
): Promise<boolean> {
  const allow = action.ownerMayAllow;
  if (!isOwnerMayAllow(allow)) return false;
  // A machine action opens only for the start-a-print switch, and that switch
  // opens nothing that is not physical: the other two switches never reach a
  // machine, whatever a manifest says.
  if ((allow === "start-a-print") !== isPhysicalEffect(action.effect)) return false;
  if (!ownersSwitchMayOpenFor(asker.aiDoor) || asker.role !== "owner" || !asker.apiTokenId) return false;
  const conn = await connectionOfToken(asker.apiTokenId);
  return !!conn && (await switchIsOn(asker.orgId, conn, allow));
}

// ── where the owner can turn it on, said only if it is true ──────────────

/** The sentence a refused start ends with: where the owner allows this
 *  connection, but only if the switch list would show one for the credential
 *  that asked. An assistant signed in with a login session rather than an API
 *  token or a connector has no connection to switch on, and one whose token
 *  is held to capability scopes, to looking only, to another workspace or to
 *  another person is left out of the list on purpose; sending the owner to a
 *  list with no row for it only sends them hunting. */
export async function startSwitchHint(asker: { orgId: string; userId: string; apiTokenId?: string | null }): Promise<string> {
  // Only wording: a read that fails must never turn a refusal into an error.
  return startSwitchHintFor(asker).catch(() => START_SWITCH_WHERE);
}

async function startSwitchHintFor(asker: { orgId: string; userId: string; apiTokenId?: string | null }): Promise<string> {
  const fix = "Connect the assistant with an API token made under Configuration, Connect an AI assistant (no capability scopes, and not look-only), or as a connector, then allow it there.";
  if (!asker.apiTokenId) {
    return `This assistant is signed in with a login session, not an API token or a connector, so it has no connection the owner can switch on. ${fix}`;
  }
  const conn = await connectionOfToken(asker.apiTokenId);
  if (!conn) return `This token cannot be traced to a token or connector that still exists, so the owner has no switch for it. ${fix}`;
  if (conn.kind === "grant") return START_SWITCH_WHERE;
  const t = await meta.selectFrom("api_tokens").select(["user_id", "org_id", "scopes", "access", "expires_at", "revoked_at"]).where("id", "=", conn.id).executeTakeFirst();
  if (!t || t.revoked_at) return `The token this assistant started from is revoked, so the owner has no switch for it. ${fix}`;
  if (t.scopes && t.scopes.length > 0) return `This token is held to capability scopes (${t.scopes.slice(0, 3).join(", ")}${t.scopes.length > 3 ? ", ..." : ""}), so it is never listed and cannot be switched on. ${fix}`;
  if (t.access === "look") return `This token is look-only, so it is never listed and cannot be switched on. ${fix}`;
  if (t.expires_at && new Date(t.expires_at).getTime() <= Date.now()) return `The token this assistant started from has expired, so the owner has no switch for it. ${fix}`;
  if (t.org_id && t.org_id !== asker.orgId) return `This token belongs to another workspace, so it has no switch here. ${fix}`;
  if (t.user_id !== asker.userId) return `This token belongs to another person, so it is not on the owner's list. ${fix}`;
  return START_SWITCH_WHERE;
}

// ── the switch's own routes ──────────────────────────────────────────────

export interface SwitchRow {
  kind: ConnectionKind;
  id: string;
  name: string;
  how: "api-token" | "connector";
  access: string | null;
  last_used_at: string | null;
  may_start_prints: boolean;
  may_delete_records: boolean;
  may_answer_camera_watch: boolean;
}

/** The person's own connections that can reach this workspace, with the
 *  switch each has here. A token made with another token is left out (it
 *  follows its parent); so is one held to capability scopes or to look only. */
export async function connectionsWithSwitch(orgId: string, userId: string): Promise<SwitchRow[]> {
  const tokens = await meta
    .selectFrom("api_tokens")
    .select(["id", "name", "access", "last_used_at", "scopes", "expires_at"])
    .where("user_id", "=", userId)
    .where("revoked_at", "is", null)
    .where("parent_token_id", "is", null)
    .where("grant_id", "is", null)
    .where((eb) => eb.or([eb("org_id", "is", null), eb("org_id", "=", orgId)]))
    .orderBy("created_at", "desc")
    .execute();
  const grants = await meta
    .selectFrom("oauth_grants as g")
    .innerJoin("oauth_clients as c", "c.client_id", "g.client_id")
    .select(["g.id as id", "c.client_name as client_name", "g.access as access", "g.last_used_at as last_used_at"])
    .where("g.user_id", "=", userId)
    .where("g.org_id", "=", orgId)
    .where("g.revoked_at", "is", null)
    .orderBy("g.created_at", "desc")
    .execute();
  const rows = await meta.selectFrom("assistant_start_switches").selectAll().where("org_id", "=", orgId).execute();
  const flag = (kind: string, id: string) => rows.find((r) => r.connection_kind === kind && r.connection_id === id);
  const flags = (kind: string, id: string) => ({
    may_start_prints: flag(kind, id)?.may_start_prints === true,
    may_delete_records: flag(kind, id)?.may_delete_records === true,
    may_answer_camera_watch: flag(kind, id)?.may_answer_camera_watch === true,
  });
  const now = Date.now();
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return [
    ...tokens
      .filter((t) => (!t.scopes || t.scopes.length === 0) && t.access !== "look" && (!t.expires_at || new Date(t.expires_at).getTime() > now))
      .map((t): SwitchRow => ({ kind: "token", id: t.id, name: t.name, how: "api-token", access: t.access, last_used_at: iso(t.last_used_at), ...flags("token", t.id) })),
    ...grants
      .filter((g) => g.access !== "look")
      .map((g): SwitchRow => ({ kind: "grant", id: g.id, name: g.client_name || "An AI assistant", how: "connector", access: g.access, last_used_at: iso(g.last_used_at), ...flags("grant", g.id) })),
  ];
}

export type SetSwitchResult = { ok: true; may_start_prints: boolean; name: string } | { ok: false; status: number; code: string; message: string };

/** Turn the switch on or off for one of THIS person's own connections. The
 *  route has already refused anyone who is not the workspace owner, in their
 *  own signed-in session. */
export async function setStartSwitch(orgId: string, userId: string, conn: Connection, on: boolean, allow: OwnerMayAllow = "start-a-print"): Promise<SetSwitchResult> {
  const column = OWNER_WORDS_SWITCHES[allow].column;
  const flag = { [column]: on } as Partial<Record<OwnerWordsColumn, boolean>>;
  let name: string;
  if (conn.kind === "token") {
    const t = await meta.selectFrom("api_tokens").select(["name", "user_id", "org_id", "parent_token_id", "revoked_at", "grant_id"]).where("id", "=", conn.id).executeTakeFirst();
    if (!t || t.user_id !== userId || t.revoked_at) return { ok: false, status: 404, code: "not_found", message: "No such connection of yours." };
    if (t.org_id && t.org_id !== orgId) return { ok: false, status: 404, code: "not_found", message: "That connection does not reach this workspace." };
    if (t.parent_token_id || t.grant_id) return { ok: false, status: 400, code: "follows_its_parent", message: "That token was made by another connection and follows its setting. Change the one that made it." };
    name = t.name;
  } else {
    const g = await meta
      .selectFrom("oauth_grants as g")
      .innerJoin("oauth_clients as c", "c.client_id", "g.client_id")
      .select(["g.user_id as user_id", "g.org_id as org_id", "g.revoked_at as revoked_at", "c.client_name as client_name"])
      .where("g.id", "=", conn.id)
      .executeTakeFirst();
    if (!g || g.user_id !== userId || g.org_id !== orgId || g.revoked_at) return { ok: false, status: 404, code: "not_found", message: "No such connection of yours in this workspace." };
    name = g.client_name || "An AI assistant";
  }
  await meta
    .insertInto("assistant_start_switches")
    .values({ org_id: orgId, connection_kind: conn.kind, connection_id: conn.id, ...flag, set_by: userId })
    .onConflict((b) => b.columns(["org_id", "connection_kind", "connection_id"]).doUpdateSet({ ...flag, set_by: userId, set_at: sql`now()` }))
    .execute();
  await activity
    .log({
      orgId,
      userId,
      action: on ? "assistant_start_switched_on" : "assistant_start_switched_off",
      ref: { module: null, entityType: "assistant_connection", entityId: conn.id },
      diff: { connection: name, kind: conn.kind, switch: allow, ...flag },
    })
    .catch((err) => console.warn(`[assistant-start] could not log the switch: ${(err as Error).message}`));
  return { ok: true, may_start_prints: on, name };
}

// ── one go-ahead, one start ──────────────────────────────────────────────

export interface StartRequest {
  orgId: string;
  conn: Connection;
  userId: string;
  apiTokenId: string | null;
  actionId: string;
  requestId: string;
  words: string;
  /** The printer as the call named it (a name or a serial). */
  device: string;
  file: string;
  /** The Bambu connection the call named, if any. */
  connection: string;
}

export type ClaimResult =
  | { go: true; claimId: string }
  | { go: false; replay: unknown }
  | { go: false; refusal: { status: number; code: string; message: string } };

const keyOf = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const lower = (s: string) => s.trim().toLowerCase();

/** Claim the one start this go-ahead pays for, before the driver is called.
 *
 *  - The same request id again answers what the first answered, and never
 *    starts a second print.
 *  - A start still in flight, or whose outcome is not known (a timeout, a
 *    crash), counts as spent.
 *  - A start Cobblr or the printer refused before sending is not spent: the
 *    same request id is claimed again.
 *  - The same words for the same printer (or file) under a NEW request id
 *    inside ten minutes are a retry loop, not a new yes.
 *  Serialised per workspace + words, so two at once cannot both pass. */
export async function claimStart(r: StartRequest): Promise<ClaimResult> {
  const wordsKey = keyOf([normaliseWords(r.words)]);
  const argsKey = keyOf([lower(r.device), r.file.trim(), lower(r.connection), wordsKey]);
  return meta.transaction().execute(async (trx): Promise<ClaimResult> => {
    await sql`select pg_advisory_xact_lock(hashtext(${`start:${r.orgId}:${wordsKey}`}))`.execute(trx);
    // The switch may have been turned off since the door asked.
    const stillOn = await trx
      .selectFrom("assistant_start_switches")
      .select("may_start_prints")
      .where("org_id", "=", r.orgId)
      .where("connection_kind", "=", r.conn.kind)
      .where("connection_id", "=", r.conn.id)
      .executeTakeFirst();
    if (stillOn?.may_start_prints !== true) {
      return { go: false, refusal: { status: 403, code: "needs_a_person", message: `Starting a print is no longer allowed for this connection. ${START_SWITCH_WHERE}` } };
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
        return { go: false, refusal: { status: 409, code: "request_id_reused", message: "That request_id was already used for a different start. Use a new request_id for a new start, with the owner's words for it." } };
      }
      if (existing.state === "started") return { go: false, replay: existing.result };
      if (existing.state === "claimed") {
        return { go: false, refusal: { status: 409, code: "start_already_spent", message: "This go-ahead was already used and that start may have been sent, so it is not sent again. Look at the printer; if it did not start, ask the owner again and use a new request_id." } };
      }
      // refused before anything was sent: not spent, claim it again.
      await trx.updateTable("assistant_start_claims").set({ state: "claimed", outcome: null, result: null, settled_at: null, created_at: sql`now()` }).where("id", "=", existing.id).execute();
      return { go: true, claimId: existing.id };
    }
    const since = new Date(Date.now() - START_SAME_WORDS_WINDOW_MS);
    const loop = await trx
      .selectFrom("assistant_start_claims")
      .select("id")
      .where("org_id", "=", r.orgId)
      .where("words_key", "=", wordsKey)
      .where("state", "in", ["claimed", "started"])
      .where("created_at", ">", since)
      .where((eb) => eb.or([eb("device_ref", "=", lower(r.device)), eb("device_serial", "=", lower(r.device)), eb("file", "=", r.file.trim())]))
      .limit(1)
      .executeTakeFirst();
    if (loop) {
      return { go: false, refusal: { status: 429, code: "same_words_again", message: "Those same words were already used to start this printer or file in the last 10 minutes, so this reads as a retry loop, not a new yes. If the owner really wants it again, ask them and quote what they say now." } };
    }
    // Another call with the same request id but other words holds a different
    // lock; the unique key still says only one of them is first.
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
        device_ref: lower(r.device),
        device_serial: null,
        file: r.file.trim(),
        args_key: argsKey,
        outcome: null,
        result: null,
        settled_at: null,
      })
      .onConflict((b) => b.columns(["org_id", "connection_kind", "connection_id", "request_id"]).doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!inserted) {
      return { go: false, refusal: { status: 409, code: "request_id_reused", message: "That request_id was just used for another start. Use a new request_id for a new start, with the owner's words for it." } };
    }
    return { go: true, claimId: inserted.id };
  });
}

export type StartOutcome =
  | { kind: "started"; result: Record<string, unknown>; deviceSerial: string | null }
  | { kind: "not-sent"; reason: string }
  | { kind: "unknown"; reason: string };

/** Record how the claimed start ended. Only `not-sent` gives the go-ahead
 *  back; a start that was sent is kept with its answer to replay, and one
 *  whose outcome is unknown stays claimed, which is spent. */
export async function settleStart(claimId: string, o: StartOutcome): Promise<void> {
  const base = { settled_at: sql<Date>`now()` };
  if (o.kind === "started") {
    await meta
      .updateTable("assistant_start_claims")
      .set({ ...base, state: "started", outcome: "started", result: JSON.stringify(o.result) as unknown, device_serial: o.deviceSerial ? lower(o.deviceSerial) : null })
      .where("id", "=", claimId)
      .where("state", "=", "claimed")
      .execute();
  } else if (o.kind === "not-sent") {
    await meta.updateTable("assistant_start_claims").set({ ...base, state: "refused", outcome: `not sent: ${o.reason}`.slice(0, 500) }).where("id", "=", claimId).where("state", "=", "claimed").execute();
  } else {
    await meta.updateTable("assistant_start_claims").set({ outcome: `outcome unknown: ${o.reason}`.slice(0, 500) }).where("id", "=", claimId).where("state", "=", "claimed").execute();
  }
}

/** What the activity log and the owner's notification say about one start. */
export interface StartRecord {
  orgId: string;
  userId: string;
  connectionName: string;
  connection: Connection;
  words: string;
  file: string;
  device: string;
  /** The printer's name and its connection's, when the action said. */
  where: string | null;
  outcome: string;
  /** What the action said about nobody watching this print, when it said so: said in the notice as it is. */
  unwatched?: string | null;
  started: boolean;
  unknown: boolean;
  link: string | null;
}

export async function connectionName(conn: Connection): Promise<string> {
  if (conn.kind === "token") {
    const t = await meta.selectFrom("api_tokens").select("name").where("id", "=", conn.id).executeTakeFirst();
    return t?.name ?? "An API token";
  }
  const g = await meta
    .selectFrom("oauth_grants as g")
    .innerJoin("oauth_clients as c", "c.client_id", "g.client_id")
    .select("c.client_name as name")
    .where("g.id", "=", conn.id)
    .executeTakeFirst();
  return g?.name || "An AI assistant";
}

/** Keep what happened in the activity log and tell the owner. Best effort
 *  both ways: neither may change what the start did. */
export async function recordStart(s: StartRecord, claimId: string): Promise<void> {
  await activity
    .log({
      orgId: s.orgId,
      userId: s.userId,
      action: "assistant_print_start",
      ref: { module: null, entityType: "assistant_print_start", entityId: claimId },
      diff: {
        connection: s.connectionName,
        connection_kind: s.connection.kind,
        connection_id: s.connection.id,
        words_the_assistant_reported: s.words,
        file: s.file,
        printer: s.device,
        where: s.where,
        outcome: s.outcome,
      },
    })
    .catch((err) => console.warn(`[assistant-start] could not log the start: ${(err as Error).message}`));
  if (!s.started && !s.unknown) return;
  const at = s.where ? ` (${s.where})` : "";
  const nobody = s.unwatched ? ` ${s.unwatched}` : "";
  const message = s.started
    ? `${s.connectionName} started ${s.file} on ${s.device}${at}.${nobody} The assistant says you said: “${s.words}”`
    : `${s.connectionName} tried to start ${s.file} on ${s.device}${at} and it is not known whether the start was sent. Look at the printer. The assistant says you said: “${s.words}”`;
  await dispatch({
    orgId: s.orgId,
    userId: s.userId,
    eventType: "platform.assistant.print_started",
    entityType: "assistant_print_start",
    entityId: claimId,
    message,
    priority: "high",
    ...(s.link ? { link_url: s.link } : { no_link_reason: "the printer is named in the sentence; there is no page for one start" }),
    card: {
      heading: s.started ? "An assistant started a print" : "An assistant tried to start a print",
      body: message,
    },
  }).catch((err) => console.warn(`[assistant-start] could not tell the owner: ${(err as Error).message}`));
}

// ── the invoke route's half ──────────────────────────────────────────────

export interface StartRefusal {
  status: number;
  code: string;
  message: string;
}

export type StartContext =
  | { applies: false }
  | { applies: true; refusal: StartRefusal }
  | { applies: true; request: StartRequest; connection: Connection };

/** Is this call an authorized start, and does it carry what one must?
 *
 *  It applies to an assistant door calling an action that declares
 *  `ownerMayAllow`. The door has already let it past only if the owner's
 *  switch is on; this asks again from the same source, so the two cannot
 *  drift, and then names every field the call lacks. */
export async function startContextOf(
  asker: { orgId: string; userId: string; role: string; aiDoor?: string | null; apiTokenId?: string | null },
  safety: { id: string; effect: string | null; ownerMayAllow: string | null } | null,
  body: { authorization?: { words?: unknown; request_id?: unknown } | null; args?: Record<string, unknown> | null },
): Promise<StartContext> {
  if (!asker.aiDoor || safety?.ownerMayAllow !== "start-a-print") return { applies: false };
  if (!(await ownerHasOpenedIt(asker, safety))) {
    return { applies: true, refusal: { status: 403, code: "needs_a_person", message: `This connection may not start a print. ${await startSwitchHint(asker)}` } };
  }
  const gaps = missingStartFields(body);
  if (gaps.length) return { applies: true, refusal: { status: 400, code: "start_needs_fields", message: missingStartSentence(gaps) } };
  const conn = await connectionOfToken(asker.apiTokenId);
  if (!conn) return { applies: true, refusal: { status: 403, code: "needs_a_person", message: `This connection may not start a print. ${START_SWITCH_WHERE}` } };
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const args = body.args ?? {};
  return {
    applies: true,
    connection: conn,
    request: {
      orgId: asker.orgId,
      conn,
      userId: asker.userId,
      apiTokenId: asker.apiTokenId ?? null,
      actionId: safety.id,
      requestId: text(body.authorization?.request_id),
      words: text(body.authorization?.words),
      device: text(args.device),
      file: text(args.file),
      connection: text(args.connection),
    },
  };
}

export interface StartRun {
  request: StartRequest;
  connection: Connection;
}

export type RunResult = { go: true; result: unknown } | { go: false; replay: unknown } | { go: false; refusal: StartRefusal };

type StartData = { device?: string; connection?: string; printer?: string; connection_label?: string; unwatched?: string };

async function finishStart(claimId: string, run: StartRun, how: "started" | "not-sent" | "unknown", answer: Record<string, unknown> | null, reason: string): Promise<void> {
  const data = (answer?.data ?? null) as StartData | null;
  const r = run.request;
  await settleStart(
    claimId,
    how === "started" ? { kind: "started", result: answer ?? {}, deviceSerial: data?.device ?? null } : how === "not-sent" ? { kind: "not-sent", reason } : { kind: "unknown", reason },
  ).catch((e) => console.error("[assistant-start] could not settle a claim (it stays spent):", (e as Error).message));
  await recordStart(
    {
      orgId: r.orgId,
      userId: r.userId,
      connectionName: await connectionName(run.connection).catch(() => "An AI assistant"),
      connection: run.connection,
      words: r.words,
      file: r.file,
      device: data?.printer ?? r.device,
      where: data?.connection_label ? `on ${data.connection_label}` : null,
      outcome: how === "started" ? "started" : how === "not-sent" ? `not sent: ${reason}` : `outcome unknown: ${reason}`,
      started: how === "started",
      unknown: how === "unknown",
      ...(typeof data?.unwatched === "string" && data.unwatched ? { unwatched: data.unwatched.slice(0, 300) } : {}),
      link: data?.connection && data?.device ? `/station/machine/${data.connection}/${data.device}` : null,
    },
    claimId,
  );
}

/** A start the action refused ONLY because of the bed (it says so in its data)
 *  is held for the owner with one card, and the assistant is told so instead of
 *  being left at a dead end (#10009). Any other refusal is returned as it was. */
async function heldForTheBed(run: StartRun, answered: { error?: unknown; data?: unknown }, result: unknown): Promise<unknown> {
  const data = (answered.data ?? null) as (StartData & { held_for_bed?: unknown }) | null;
  if (data?.held_for_bed !== true || typeof answered.error !== "string") return result;
  const r = run.request;
  const { leaveBedRequest, bedHeldSentence } = await import("./assistant-start-requests.js");
  const left = await leaveBedRequest({
    orgId: r.orgId, userId: r.userId, connection: run.connection, words: r.words, requestId: r.requestId, file: r.file,
    printer: data.printer ?? r.device, device: data.device ?? r.device, connectionArg: data.connection ?? (r.connection || null),
  });
  if (!left) return result;
  return { ...answered, ok: false, error: `${answered.error} ${bedHeldSentence(left)}`, data: { ...data, held_request_id: left.id } };
}

/** Claim the go-ahead, run the action, and settle the claim by how it ended.
 *
 *  What the action answers is the whole of how it ended: `ok: false` is its
 *  refusal (nothing was sent: the go-ahead is given back), `ok: true` is a
 *  start that was sent (kept, with its answer, to replay), and a throw, or an
 *  answer that does not say, is not known (the go-ahead stays spent). A throw
 *  is passed on to the caller once the claim is settled. */
export async function runOneStart(run: StartRun, invoke: () => Promise<unknown>): Promise<RunResult> {
  const claim = await claimStart(run.request);
  if (!claim.go) return claim;
  let result: unknown;
  try {
    result = await invoke();
  } catch (err) {
    await finishStart(claim.claimId, run, "unknown", null, "the action crashed or timed out before saying");
    throw err;
  }
  const answered = result as { ok?: unknown; error?: unknown } | null;
  if (answered?.ok === true) await finishStart(claim.claimId, run, "started", answered as Record<string, unknown>, "");
  else if (answered?.ok === false) await finishStart(claim.claimId, run, "not-sent", null, typeof answered.error === "string" ? answered.error : "the action declined");
  else await finishStart(claim.claimId, run, "unknown", null, "the action did not say whether it ran");
  return { go: true, result: answered?.ok === false ? await heldForTheBed(run, answered as { error?: unknown; data?: unknown }, result) : result };
}

// ── the route that sets the switch ───────────────────────────────────────

interface SwitchReq {
  params: { kind?: string; id?: string };
  body: unknown;
  session?: { id: string; ai_door?: string | null } | undefined;
  tenant?: { org: { id: string }; role: string } | undefined;
}
interface SwitchRes {
  status(code: number): { json(body: unknown): unknown };
  json(body: unknown): unknown;
}

/** PUT /orgs/:slug/assistant-connections/:kind/:id/may-start-prints
 *
 *  Only the workspace owner, in their own signed-in session, for one of their
 *  own connections. An assistant that could turn this on would unlock itself,
 *  so requireAPerson refuses every assistant door first (an API token, a
 *  connector, the MCP endpoint, a call the api makes to itself on an
 *  assistant's behalf), before anything is read or written. */
export async function answerSetStartSwitch(req: SwitchReq, res: SwitchRes, allow: OwnerMayAllow = "start-a-print"): Promise<void> {
  if (!(await requireAPerson(req, res))) return;
  if (req.tenant?.role !== "owner" || !req.session) {
    res.status(403).json({ error: { code: "forbidden", message: "Only the workspace owner can let an assistant act on their words." } });
    return;
  }
  const enabled = (req.body as { enabled?: unknown } | null)?.enabled;
  const { kind, id } = req.params;
  if (typeof enabled !== "boolean" || (kind !== "token" && kind !== "grant") || !id || !/^[0-9a-f-]{36}$/i.test(id)) {
    res.status(400).json({ error: { code: "invalid_body", message: "Say which of your connections, and { enabled: true | false }." } });
    return;
  }
  const done = await setStartSwitch(req.tenant.org.id, req.session.id, { kind, id }, enabled, allow);
  if (!done.ok) {
    res.status(done.status).json({ error: { code: done.code, message: done.message } });
    return;
  }
  res.json({ ok: true, enabled: done.may_start_prints, may_start_prints: done.may_start_prints });
}
