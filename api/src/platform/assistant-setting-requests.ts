// An assistant asks its owner to change a setting (#9913 follow-up).
//
// The owner told the assistant to do something it is not allowed to do yet,
// and should not have to hunt through menus for the switch. The assistant asks
// with the owner's quoted words; Cobblr stores the request, tells the owner
// (assistant-request-notices.ts), and the owner approves it on a card or on
// the approvals page. Approving changes the setting AS the owner.
//
//   - Only with the owner's words: none, no row and no notification.
//   - Only a setting in the closed list (assistant-settings.ts), each with its
//     own apply here, so the types refuse a setting with no way to apply it.
//   - One waiting request per setting per connection: a repeat reuses it and
//     sends no second notification. A setting already on raises nothing.
//   - Nothing approves it but a person's own signed-in session
//     (isAPersonsOwnAnswer): no assistant, token or app, the same gate as Start.
//   - The assistant reads how it went, for its own connection's requests only.

import { randomUUID } from "node:crypto";
import { isAPersonsOwnAnswer } from "@cobblr/platform-contract/person-door";
import { START_REQUEST_ID_MAX, START_WORDS_MAX } from "@cobblr/platform-contract/assistant-start";
import {
  ASSISTANT_SETTINGS,
  ASSISTANT_SETTING_IDS,
  SETTING_REQUEST_TTL_MS,
  SETTING_WORDS_NEEDED,
  isAssistantSettingId,
  waitingSettingSentence,
  type AssistantSettingId,
} from "@cobblr/platform-contract/assistant-settings";
import { meta } from "../db/meta.js";
import * as activity from "./activity.js";
import { settleCard, tellTheOwner } from "./assistant-request-notices.js";
import { connectionName, connectionOfToken, setStartSwitch, startSwitchHint, startSwitchIsOn, type Connection } from "./assistant-start.js";

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export interface SettingRequestRow {
  id: string;
  group_id: string | null;
  org_id: string;
  user_id: string;
  connection_kind: "token" | "grant";
  connection_id: string;
  connection_name: string;
  setting: string;
  words: string;
  asker_request_id: string | null;
  status: "waiting" | "approved" | "declined" | "expired" | "failed";
  outcome: string | null;
  notification_id: string | null;
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
}

export interface SettingDeps {
  now: () => Date;
  person: () => Promise<boolean>;
  /** The person's role in the workspace, or null if they are not a member. */
  roleOf: (orgId: string, userId: string) => Promise<string | null>;
  /** The settings that may be asked for; the real list unless a test adds one. */
  defs?: Record<string, SettingDef>;
}

export const realSettingDeps: SettingDeps = {
  now: () => new Date(),
  person: () => isAPersonsOwnAnswer({}),
  roleOf: async (orgId, userId) => {
    const m = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).executeTakeFirst();
    return m?.role ?? null;
  },
};

// ── the closed list: one row per setting an assistant may ask for ────────

export interface SettingDef {
  /** The workspace role that may approve it (the role the setting's own route asks of a person). */
  approver: "owner";
  isOn(orgId: string, conn: Connection): Promise<boolean>;
  apply(orgId: string, userId: string, conn: Connection): Promise<{ ok: true; summary: string } | { ok: false; message: string }>;
}

const SETTINGS: Record<AssistantSettingId, SettingDef> & Record<string, SettingDef> = {
  "may-start-prints": {
    approver: "owner",
    isOn: (orgId, conn) => startSwitchIsOn(orgId, conn),
    apply: async (orgId, userId, conn) => {
      const done = await setStartSwitch(orgId, userId, conn, true);
      return done.ok ? { ok: true, summary: `${done.name} may now start prints when you tell it to.` } : { ok: false, message: done.message };
    },
  },
};

// ── raising it ───────────────────────────────────────────────────────────

export type ItemState = "waiting" | "already_waiting" | "already_on";
export interface RaisedItem {
  setting: AssistantSettingId;
  state: ItemState;
  id: string | null;
  expires_at: string | null;
}
export type Raised =
  | { ok: false; code: string; message: string }
  | { ok: true; group_id: string | null; items: RaisedItem[]; message: string };

export interface SettingAsker {
  orgId: string;
  userId: string;
  /** The door an assistant came through, or null for a person's own call. */
  assistant: string | null;
  apiTokenId: string | null;
}

/** The assistant's half: ask for one or several settings in one call. Each
 *  item is its own row; the owner is told once, after all of them are in. */
export async function raiseSettingRequests(
  asker: SettingAsker,
  input: { settings: unknown; words: unknown; request_id?: unknown },
  deps: SettingDeps = realSettingDeps,
): Promise<Raised> {
  const refuse = (code: string, message: string): Raised => ({ ok: false, code, message });
  if (!asker.assistant) return refuse("not_an_assistant", "Only an assistant asks the owner for a setting. A person changes it under Configuration, Connect an AI assistant.");
  const words = text(input.words);
  if (!words) return refuse("words_needed", SETTING_WORDS_NEEDED);
  if (words.length > START_WORDS_MAX) return refuse("words_too_long", `Quote the owner's words in at most ${START_WORDS_MAX} characters.`);
  const askerRequestId = text(input.request_id).slice(0, START_REQUEST_ID_MAX) || null;
  const asked = Array.isArray(input.settings) ? input.settings : typeof input.settings === "string" ? input.settings.split(/[,\s]+/) : [];
  const wanted = [...new Set(asked.map(text).filter(Boolean))];
  if (!wanted.length) return refuse("setting_needed", `Say which setting: ${ASSISTANT_SETTING_IDS.join(", ")}.`);
  const defs = deps.defs ?? SETTINGS;
  const unknown = wanted.filter((w) => !(w in defs));
  if (unknown.length) return refuse("unknown_setting", `An assistant may ask for ${ASSISTANT_SETTING_IDS.join(", ")}, not ${unknown.join(", ")}.`);
  const conn = await connectionOfToken(asker.apiTokenId);
  if (!conn) return refuse("no_connection", `There is no connection to change for this assistant. ${await startSwitchHint({ orgId: asker.orgId, userId: asker.userId, apiTokenId: asker.apiTokenId })}`);
  const role = await deps.roleOf(asker.orgId, asker.userId);
  if (role !== "owner") return refuse("owner_only", "Only the workspace owner can allow this, and the person this assistant works for is not the owner.");

  const now = deps.now();
  const name = await connectionName(conn).catch(() => "An AI assistant");
  const groupId = randomUUID();
  const items: RaisedItem[] = [];
  let made = 0;
  for (const setting of wanted as AssistantSettingId[]) {
    if (await defs[setting]!.isOn(asker.orgId, conn)) {
      items.push({ setting, state: "already_on", id: null, expires_at: null });
      continue;
    }
    // A request whose time is up no longer holds the one place for its setting.
    await meta
      .updateTable("assistant_setting_requests")
      .set({ status: "expired", decided_at: now })
      .where("org_id", "=", asker.orgId).where("connection_kind", "=", conn.kind).where("connection_id", "=", conn.id)
      .where("setting", "=", setting).where("status", "=", "waiting").where("expires_at", "<=", now)
      .execute();
    const waitingRow = () =>
      meta
        .selectFrom("assistant_setting_requests")
        .select(["id", "expires_at"])
        .where("org_id", "=", asker.orgId).where("connection_kind", "=", conn.kind).where("connection_id", "=", conn.id)
        .where("setting", "=", setting).where("status", "=", "waiting")
        .executeTakeFirst();
    const open = await waitingRow();
    if (open) {
      items.push({ setting, state: "already_waiting", id: open.id, expires_at: new Date(open.expires_at).toISOString() });
      continue;
    }
    const expiresAt = new Date(now.getTime() + SETTING_REQUEST_TTL_MS);
    const row = await meta
      .insertInto("assistant_setting_requests")
      .values({
        group_id: groupId,
        org_id: asker.orgId,
        user_id: asker.userId,
        connection_kind: conn.kind,
        connection_id: conn.id,
        connection_name: name,
        setting,
        words,
        asker_request_id: askerRequestId,
        outcome: null,
        notification_id: null,
        expires_at: expiresAt,
        decided_at: null,
      })
      .onConflict((oc) => oc.doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!row) {
      const raced = await waitingRow();
      items.push({ setting, state: "already_waiting", id: raced?.id ?? null, expires_at: raced ? new Date(raced.expires_at).toISOString() : null });
      continue;
    }
    made++;
    items.push({ setting, state: "waiting", id: row.id, expires_at: expiresAt.toISOString() });
  }
  if (made > 0) await tellTheOwner(asker.orgId, asker.userId, now);

  const waiting = items.filter((i): i is RaisedItem & { id: string; expires_at: string } => i.id !== null && i.expires_at !== null);
  const on = items.filter((i) => i.state === "already_on").map((i) => ASSISTANT_SETTINGS[i.setting]?.alreadyOn ?? `${i.setting} is already on.`);
  const parts = [
    ...(waiting.length ? [waitingSettingSentence(waiting.map((w) => ({ id: w.id, setting: w.setting, expires_at: w.expires_at })), made > 1 ? groupId : null)] : []),
    ...(on.length ? [`Nothing to ask: ${on.join(" ")}`] : []),
  ];
  return { ok: true, group_id: made > 1 ? groupId : null, items, message: parts.join(" ") };
}

// ── answering it ─────────────────────────────────────────────────────────

export type Answer = { ok: true; message: string } | { ok: false; message: string };

const NOT_A_PERSON = "Only you can answer this, in the app. An assistant cannot approve its own request.";

async function lapseIfOld(row: SettingRequestRow, now: Date): Promise<boolean> {
  if (row.status !== "waiting" || now.getTime() <= new Date(row.expires_at).getTime()) return false;
  await meta.updateTable("assistant_setting_requests").set({ status: "expired", decided_at: now }).where("id", "=", row.id).where("status", "=", "waiting").execute();
  await settleCard(row.notification_id, row.org_id, row.user_id, now);
  return true;
}

async function load(id: string, orgId: string, userId: string): Promise<{ row: SettingRequestRow } | { refusal: string }> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return { refusal: "That request is not here any more." };
  const row = (await meta.selectFrom("assistant_setting_requests").selectAll().where("id", "=", id).executeTakeFirst()) as SettingRequestRow | undefined;
  if (!row || row.org_id !== orgId) return { refusal: "That request is not here any more." };
  if (row.user_id !== userId) return { refusal: "Only the person the assistant was working for can answer this." };
  return { row };
}

function alreadyAnswered(row: SettingRequestRow): string {
  switch (row.status) {
    case "approved": return "That was already approved.";
    case "declined": return "You already declined that.";
    case "expired": return "That request ran out of time. Ask the assistant again if you still want it.";
    case "failed": return row.outcome || "That was approved but the change could not be made.";
    default: return "That was already answered.";
  }
}

export async function declineSettingRequest(id: string, orgId: string, userId: string, deps: SettingDeps = realSettingDeps): Promise<Answer> {
  if (!(await deps.person())) return { ok: false, message: NOT_A_PERSON };
  const got = await load(id, orgId, userId);
  if ("refusal" in got) return { ok: false, message: got.refusal };
  const now = deps.now();
  if (await lapseIfOld(got.row, now)) return { ok: false, message: alreadyAnswered({ ...got.row, status: "expired" }) };
  const won = await meta
    .updateTable("assistant_setting_requests")
    .set({ status: "declined", decided_at: now, outcome: "declined" })
    .where("id", "=", id).where("status", "=", "waiting")
    .returningAll()
    .executeTakeFirst();
  if (!won) return { ok: false, message: alreadyAnswered(got.row) };
  await settleCard(won.notification_id, orgId, userId, now);
  await log(won as unknown as SettingRequestRow, userId, "declined");
  return { ok: true, message: `Declined. ${won.connection_name} stays as it was.` };
}

/** Approve: change the setting as the person, once. */
export async function approveSettingRequest(id: string, orgId: string, userId: string, deps: SettingDeps = realSettingDeps): Promise<Answer> {
  if (!(await deps.person())) return { ok: false, message: NOT_A_PERSON };
  const got = await load(id, orgId, userId);
  if ("refusal" in got) return { ok: false, message: got.refusal };
  const now = deps.now();
  if (await lapseIfOld(got.row, now)) return { ok: false, message: alreadyAnswered({ ...got.row, status: "expired" }) };
  if (got.row.status !== "waiting") return { ok: false, message: alreadyAnswered(got.row) };
  const def = (deps.defs ?? SETTINGS)[got.row.setting];
  if (!def) return { ok: false, message: "That setting is not one an assistant may ask for any more." };
  if ((await deps.roleOf(orgId, userId)) !== def.approver) return { ok: false, message: "Only the workspace owner can allow this." };

  const claimed = await meta
    .updateTable("assistant_setting_requests")
    .set({ status: "approved", outcome: "approving", decided_at: now })
    .where("id", "=", id).where("status", "=", "waiting").where("expires_at", ">", now)
    .returningAll()
    .executeTakeFirst();
  if (!claimed) return { ok: false, message: "That was already answered, or ran out of time." };
  const row = claimed as unknown as SettingRequestRow;
  const done = await def.apply(orgId, userId, { kind: row.connection_kind, id: row.connection_id }).catch((err: Error) => ({ ok: false as const, message: err.message }));
  if (!done.ok) {
    await meta.updateTable("assistant_setting_requests").set({ status: "failed", outcome: done.message.slice(0, 500) }).where("id", "=", id).execute();
    await settleCard(row.notification_id, orgId, userId, now);
    await log(row, userId, `not changed: ${done.message}`);
    return { ok: false, message: done.message };
  }
  await meta.updateTable("assistant_setting_requests").set({ outcome: done.summary.slice(0, 500) }).where("id", "=", id).execute();
  await settleCard(row.notification_id, orgId, userId, now);
  await log(row, userId, "approved");
  return { ok: true, message: done.summary };
}

async function log(row: SettingRequestRow, userId: string, outcome: string): Promise<void> {
  await activity
    .log({
      orgId: row.org_id,
      userId,
      action: "assistant_setting_request",
      ref: { module: null, entityType: "assistant_connection", entityId: row.connection_id },
      diff: { connection: row.connection_name, setting: row.setting, words_the_assistant_reported: row.words, confirmed_by_the_owner: true, outcome },
    })
    .catch((err) => console.warn(`[assistant-setting-requests] could not log the answer: ${(err as Error).message}`));
}

/** The person a setting request is for. */
export async function settingRequestRequester(id: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const row = await meta.selectFrom("assistant_setting_requests").select("user_id").where("id", "=", id).executeTakeFirst();
  return row?.user_id ?? null;
}

// ── the assistant reads how it went ──────────────────────────────────────

export interface RequestStatus {
  id: string;
  kind: "setting" | "print_start";
  what: string;
  status: "waiting" | "approved" | "started" | "declined" | "expired" | "failed";
  outcome: string | null;
  asked_at: string;
  expires_at: string;
  decided_at: string | null;
}

/** What this assistant connection asked for, newest first: its own connection
 *  in its own workspace only, never another's. One id narrows it. */
export async function readRequestsOf(
  asker: { orgId: string; apiTokenId: string | null },
  requestId: string | null,
  now: Date = new Date(),
): Promise<RequestStatus[]> {
  const conn = await connectionOfToken(asker.apiTokenId);
  if (!conn) return [];
  if (requestId && !/^[0-9a-f-]{36}$/i.test(requestId)) return [];
  const settings = await meta
    .selectFrom("assistant_setting_requests")
    .selectAll()
    .where("org_id", "=", asker.orgId).where("connection_kind", "=", conn.kind).where("connection_id", "=", conn.id)
    .$call((q) => (requestId ? q.where("id", "=", requestId) : q))
    .orderBy("created_at", "desc").limit(20)
    .execute();
  const starts = await meta
    .selectFrom("assistant_start_requests")
    .selectAll()
    .where("org_id", "=", asker.orgId).where("connection_kind", "=", conn.kind).where("connection_id", "=", conn.id)
    .$call((q) => (requestId ? q.where("id", "=", requestId) : q))
    .orderBy("created_at", "desc").limit(20)
    .execute();
  const lapsed = (status: string, expires: Date) => (status === "waiting" && now.getTime() > new Date(expires).getTime() ? "expired" : status);
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  const out: RequestStatus[] = [
    ...settings.map((r): RequestStatus => ({
      id: r.id,
      kind: "setting",
      what: isAssistantSettingId(r.setting) ? ASSISTANT_SETTINGS[r.setting].label : r.setting,
      status: lapsed(r.status, r.expires_at) as RequestStatus["status"],
      outcome: r.status === "waiting" ? null : r.outcome,
      asked_at: new Date(r.created_at).toISOString(),
      expires_at: new Date(r.expires_at).toISOString(),
      decided_at: iso(r.decided_at),
    })),
    ...starts.map((r): RequestStatus => ({
      id: r.id,
      kind: "print_start",
      what: `Start ${r.file} on ${r.printer}`,
      status: lapsed(r.status, r.expires_at) as RequestStatus["status"],
      outcome: r.outcome,
      asked_at: new Date(r.created_at).toISOString(),
      expires_at: new Date(r.expires_at).toISOString(),
      decided_at: iso(r.decided_at),
    })),
  ];
  return out.sort((a, b) => b.asked_at.localeCompare(a.asked_at)).slice(0, 20);
}
