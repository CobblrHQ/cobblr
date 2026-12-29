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

import { platform } from "@cobblr/platform-contract";
import { personSettingAction, type OwnerSettingResult } from "@cobblr/platform-contract/person-settings";
import { applySettingSteps, prepareSettingSteps, settingStepsInputNeeded, type OwnerSettingInput, type PinnedStep } from "./person-setting-steps.js";
import { randomUUID } from "node:crypto";
import { isAPersonsOwnAnswer } from "@cobblr/platform-contract/person-door";
import { START_REQUEST_ID_MAX, START_WORDS_MAX } from "@cobblr/platform-contract/assistant-start";
import {
  ASSISTANT_SETTINGS,
  settingChangeProvider,
  ASSISTANT_SETTING_IDS,
  SETTING_REQUEST_SUBJECT,
  SETTING_REQUEST_TTL_MS,
  SETTING_WORDS_NEEDED,
  isAssistantSettingId,
  waitingSettingSentence,
  type AssistantSettingId,
  type SettingArgs,
} from "@cobblr/platform-contract/assistant-settings";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import type { OrgRoleName } from "@cobblr/platform-contract/org-roles";
import { meta } from "../db/meta.js";
import * as activity from "./activity.js";
import { settleCard, tellTheOwner } from "./assistant-request-notices.js";
import { connectionName, connectionOfToken, setStartSwitch, startSwitchHint, startSwitchIsOn, type Connection } from "./assistant-start.js";
import { currentActor, currentNoticePress } from "../lib/request-context.js";
import { addRecipient, handoffProofRefusal, preparedRecipient, recipientIsThere, setSwitch, type Proof } from "./secret-handoff.js";
import { applyRun, notAskable, prepareRun, RUN_ASK_HOW } from "./assistant-run-requests.js";
import { alreadyDecided } from "./request-closing.js";
import { registerSettingAskCloser } from "./assistant-start-request-subject.js";
import { KIND_CHANNEL_WORDS, choiceSentence, isKindChannel, isKnownKindPattern, kindPatternLabel, listKindChoices, setKindChoice, KIND_CHANNELS, type KindChannel } from "./notification-kind-channels.js";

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
  args: SettingArgs | null;
  subject: string;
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

export type Prepared = { ok: true; args: SettingArgs; subject: string } | { ok: false; code: string; message: string };

export interface SettingDef {
  /** `owner` when only the workspace owner may ask for and approve it (a switch
   *  on the workspace's own say-so); any other role means any member, for a choice that is only
   *  theirs (their own notifications). Either way it is the person's own
   *  signed-in session that approves, never the assistant. */
  approver: OrgRoleName;
  /** A setting that takes arguments reads them here, from what the assistant
   *  sent: it returns what to keep (shown to the owner and handed back to
   *  `apply`) and what they are about, so two asks about different things wait
   *  side by side while a repeat of one is the same ask. Absent: the setting
   *  takes none. */
  prepare?(args: SettingArgs, context: { orgId: string; userId: string; askerDoor?: string }): Promise<Prepared>;
  /** A step whose own page wants the owner's password or a fresh sign-in wants
   *  it here too. Asked before the request is claimed, so a missing password
   *  leaves it waiting. */
  proof?(userId: string, proof: Proof, now: Date): Promise<{ code: string; message: string } | null>;
  /** The owner's no holds for a day for the same ask. */
  quietAfterNo?: boolean;
  /** A press counts only from the request's own notice or the approvals page. */
  ownNoticeOnly?: boolean;
  isOn(orgId: string, conn: Connection, ctx: { userId: string; args: SettingArgs | null }): Promise<boolean>;
  apply(orgId: string, userId: string, conn: Connection, args: SettingArgs | null, proof?: Proof): Promise<{ ok: true; summary: string } | { ok: false; message: string }>;
}

/** The channels an assistant named, or why they cannot be read. "none" and
 *  "bell" both mean the bell alone. */
function channelsFrom(v: unknown): { ok: true; channels: KindChannel[] } | { ok: false; message: string } {
  const said = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : null;
  if (said === null) return { ok: false, message: `Say channels: ${KIND_CHANNELS.join(", ")}, or none for the bell alone.` };
  const names = [...new Set(said.map((c) => text(c).toLowerCase()).filter((c) => c && c !== "none" && c !== "bell" && c !== "in_app"))];
  const bad = names.filter((c) => !isKindChannel(c));
  if (bad.length) return { ok: false, message: `${bad.join(", ")} is not a channel a kind can be limited to. Use ${KIND_CHANNELS.join(", ")}, or none for the bell alone.` };
  return { ok: true, channels: names as KindChannel[] };
}

const sameChannels = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((c) => b.includes(c));

const SETTINGS: Record<AssistantSettingId, SettingDef> & Record<string, SettingDef> = {
  "action-sequence": {
    approver: "owner",
    quietAfterNo: true,
    ownNoticeOnly: true,
    proof: async (userId, proof, now) => {
      const refused = await handoffProofRefusal(userId, proof, now);
      return refused?.code === "password_needed" ? { ...refused, message: "Confirm with your current password on this card." } : refused;
    },
    prepare: async (args, ctx) => {
      const prepared = await prepareSettingSteps(ctx.orgId, ctx.userId, args.steps);
      return prepared.ok ? { ok: true, args: { steps: prepared.steps, asker_door: ctx.askerDoor }, subject: prepared.subject } : prepared;
    },
    isOn: async () => false,
    // Execution takes the owner's transient input in approveSettingRequest, after the claim.
    apply: async () => ({ ok: false, message: "Answer these steps on the Approvals page." }),
  },
  "registered-change": {
    approver: "admin",
    prepare: async (args, ctx) => {
      const provider = settingChangeProvider(args);
      if (!provider) return { ok: false, code: "unavailable", message: "That kind of change is not available." };
      const prepared = await provider.prepare(ctx.orgId, args);
      return prepared.ok ? { ...prepared, args: { ...prepared.args, provider: args.provider } } : prepared;
    },
    isOn: async () => false,
    apply: async (orgId, userId, _conn, args) => {
      const provider = settingChangeProvider(args);
      return provider && args ? provider.apply(orgId, userId, args) : { ok: false, message: "That kind of change is no longer available." };
    },
  },
  "may-start-prints": {
    approver: "owner",
    isOn: (orgId, conn) => startSwitchIsOn(orgId, conn),
    apply: async (orgId, userId, conn) => {
      const done = await setStartSwitch(orgId, userId, conn, true);
      return done.ok ? { ok: true, summary: `${done.name} may now start prints when you tell it to.` } : { ok: false, message: done.message };
    },
  },
  "secret-recipient": {
    approver: "owner",
    quietAfterNo: true,
    ownNoticeOnly: true,
    prepare: (args, ctx) => preparedRecipient(ctx.orgId, args),
    proof: async (userId, proof, now) => {
      const no = await handoffProofRefusal(userId, proof, now);
      if (!no) return null;
      return { code: no.code, message: no.code === "password_needed" ? "Confirm with your password on the approvals page." : no.message };
    },
    isOn: (orgId, _conn, ctx) => recipientIsThere(orgId, ctx.args),
    apply: async (orgId, userId, _conn, args, proof = {}) => {
      const a = args ?? {};
      // What the card said is what happens: it named the switch, or it did not.
      const now = await preparedRecipient(orgId, { recipient: a.name, public_key: a.public_key });
      if (!now.ok) return { ok: false, message: now.message };
      if (now.args.switch_on && !a.switch_on) return { ok: false, message: "The secret hand-off was switched off since this was asked. Nothing was changed. It can be asked for again." };
      if (now.args.switch_on) {
        const on = await setSwitch(orgId, userId, true, proof);
        if (!on.ok) return { ok: false, message: on.message };
      }
      const added = await addRecipient(orgId, userId, { name: a.name, public_key: a.public_key }, proof);
      return added.ok ? { ok: true, summary: `Added “${String(a.name)}”, key ${added.fingerprint}. Each secret it asks for still waits for your yes.` } : { ok: false, message: added.message };
    },
  },
  "run-action": {
    // Theirs to run at all: the run asks their role and grants again, as them.
    approver: "member",
    quietAfterNo: true,
    ownNoticeOnly: true,
    prepare: (args, ctx) => prepareRun(ctx.orgId, ctx.userId, args),
    isOn: async () => false,
    apply: (orgId, userId, _conn, args) => applyRun(orgId, userId, args),
  },
  "notification-channels": {
    approver: "member",
    prepare: async (args) => {
      const kind = text(args.kind);
      if (!kind) return { ok: false, code: "kind_needed", message: "Say which kind of notification: kind, an event type such as platform.assistant.print_started, or a family ending in .* such as platform.assistant.*." };
      if (!isKnownKindPattern(kind)) return { ok: false, code: "unknown_kind", message: `${kind} is not a kind of notification here. Read the kinds with get_my_notification_delivery.` };
      const channels = channelsFrom(args.channels);
      if (!channels.ok) return { ok: false, code: "channels_needed", message: channels.message };
      const how = channels.channels.length ? `the bell and ${channels.channels.map((c) => KIND_CHANNEL_WORDS[c].toLowerCase()).join(" and ")}` : "the bell alone";
      return { ok: true, subject: kind, args: { event_type: kind, channels: channels.channels, kind_label: kindPatternLabel(kind), how } };
    },
    isOn: async (_orgId, _conn, ctx) => {
      const want = (ctx.args ?? {}) as { event_type?: string; channels?: string[] };
      const now = (await listKindChoices(ctx.userId)).find((r) => r.event_type === want.event_type);
      return !!now && sameChannels(now.channels, want.channels ?? []);
    },
    apply: async (_orgId, userId, _conn, args) => {
      const a = (args ?? {}) as { event_type?: unknown; channels?: unknown };
      const eventType = text(a.event_type);
      const channels = Array.isArray(a.channels) ? a.channels.filter(isKindChannel) : [];
      if (!eventType || !isKnownKindPattern(eventType)) return { ok: false, message: "That kind of notification is not here any more." };
      await setKindChoice(userId, eventType, channels);
      return { ok: true, summary: `Saved: ${choiceSentence(eventType, channels)}.` };
    },
  },
};

const roleMeets = (role: string | null, approver: SettingDef["approver"]) => (approver === "owner" ? role === "owner" : approver === "admin" ? roleSatisfies(role, ["admin"]) : role !== null);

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
  | { ok: true; group_id: string | null; items: RaisedItem[]; message: string; plan?: SettingArgs | null };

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
  input: { settings: unknown; words: unknown; request_id?: unknown; args?: unknown },
  deps: SettingDeps = realSettingDeps,
): Promise<Raised> {
  const refuse = (code: string, message: string): Raised => ({ ok: false, code, message });
  const registeredOnly = Array.isArray(input.settings) && input.settings.length === 1 && input.settings[0] === "registered-change";
  const ownSteps = Array.isArray(input.settings) && input.settings.length === 1 && input.settings[0] === "action-sequence" && await deps.person();
  if (!asker.assistant && !registeredOnly && !ownSteps) return refuse("not_an_assistant", "Only an assistant asks the owner for a setting. A person changes it under Configuration, Connect an AI assistant.");
  const words = text(input.words);
  if (!words) return refuse("words_needed", SETTING_WORDS_NEEDED);
  if (words.length > START_WORDS_MAX) return refuse("words_too_long", `Quote the owner's words in at most ${START_WORDS_MAX} characters.`);
  const askerRequestId = text(input.request_id).slice(0, START_REQUEST_ID_MAX) || null;
  const asked = Array.isArray(input.settings) ? input.settings : typeof input.settings === "string" ? input.settings.split(/[,\s]+/) : [];
  const wanted = [...new Set(asked.map(text).filter(Boolean))];
  if (!wanted.length) return refuse("setting_needed", `Say which setting: ${ASSISTANT_SETTING_IDS.join(", ")}.`);
  const defs = deps.defs ?? SETTINGS;
  const unknown = wanted.filter((w) => !Object.hasOwn(defs, w));
  if (unknown.length) return refuse("unknown_setting", `An assistant may ask for ${ASSISTANT_SETTING_IDS.join(", ")}, not ${unknown.join(", ")}.`);
  const conn = await connectionOfToken(asker.apiTokenId) ?? (!asker.assistant && (registeredOnly || ownSteps) && await deps.person() ? { kind: "token" as const, id: asker.userId } : null);
  if (!conn) return refuse("no_connection", `There is no connection to change for this assistant. ${await startSwitchHint({ orgId: asker.orgId, userId: asker.userId, apiTokenId: asker.apiTokenId })}`);
  const role = await deps.roleOf(asker.orgId, asker.userId);
  if (wanted.some((w) => !roleMeets(role, defs[w]!.approver))) return refuse("owner_only", wanted.some((w) => defs[w]!.approver === "admin") ? "Only a workspace connection manager can request this change." : "Only the workspace owner can allow this, and the person this assistant works for is not the owner.");
  const given = (input.args && typeof input.args === "object" && !Array.isArray(input.args) ? input.args : {}) as SettingArgs;
  const prepared = new Map<string, { args: SettingArgs | null; subject: string }>();
  for (const setting of wanted) {
    const def = defs[setting]!;
    if (!def.prepare) { prepared.set(setting, { args: null, subject: "" }); continue; }
    const got = await def.prepare(given, { orgId: asker.orgId, userId: asker.userId, askerDoor: currentActor()?.door ?? (asker.apiTokenId ? `token:${asker.apiTokenId}` : "person") });
    if (!got.ok) return refuse(got.code, got.message);
    prepared.set(setting, { args: got.args, subject: got.subject });
  }

  const now = deps.now();
  const name = asker.assistant ? await connectionName(conn).catch(() => "An AI assistant") : "You";
  const groupId = randomUUID();
  const items: RaisedItem[] = [];
  let made = 0;
  for (const setting of wanted as AssistantSettingId[]) {
    const { args: settingArgs, subject } = prepared.get(setting)!;
    if (await defs[setting]!.isOn(asker.orgId, conn, { userId: asker.userId, args: settingArgs })) {
      items.push({ setting, state: "already_on", id: null, expires_at: null });
      continue;
    }
    // A request whose time is up no longer holds the one place for its setting.
    await meta
      .updateTable("assistant_setting_requests")
      .set({ status: "expired", decided_at: now })
      .where("org_id", "=", asker.orgId).where("connection_kind", "=", conn.kind).where("connection_id", "=", conn.id)
      .where("setting", "=", setting).where("subject", "=", subject).where("status", "=", "waiting").where("expires_at", "<=", now)
      .execute();
    const waitingRow = () =>
      meta
        .selectFrom("assistant_setting_requests")
        .select(["id", "expires_at", "args"])
        .where("org_id", "=", asker.orgId).where("connection_kind", "=", conn.kind).where("connection_id", "=", conn.id)
        .where("setting", "=", setting).where("subject", "=", subject).where("status", "=", "waiting")
        .executeTakeFirst();
    if (defs[setting]!.quietAfterNo) {
      const no = await meta
        .selectFrom("assistant_setting_requests").select("id")
        .where("org_id", "=", asker.orgId).where("setting", "=", setting).where("subject", "=", subject).where("status", "=", "declined")
        .where("decided_at", ">", new Date(now.getTime() - 24 * 60 * 60_000))
        .executeTakeFirst();
      if (no) return refuse("declined", "The owner declined this within the last day. Do not ask again unless they tell you to, after that.");
    }
    const open = await waitingRow();
    if (open) {
      prepared.set(setting, { args: open.args as SettingArgs | null, subject });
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
        subject,
        // jsonb-object-ok: one small document, written once per ask.
        args: settingArgs === null ? null : JSON.stringify(settingArgs),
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
      if (raced) prepared.set(setting, { args: raced.args as SettingArgs | null, subject });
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
  return { ok: true, group_id: made > 1 ? groupId : null, items, message: parts.join(" "), ...(registeredOnly ? { plan: prepared.get("registered-change")?.args } : {}) };
}

// ── answering it ─────────────────────────────────────────────────────────

/** `code`: why, when the answer needs the person's own proof first (auth/own-proof.ts). */
export type Answer = { ok: true; message: string; owner_results?: OwnerSettingResult[] } | { ok: false; message: string; code?: string; owner_results?: OwnerSettingResult[] };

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
  const at = row.decided_at;
  switch (row.status) {
    case "approved": return alreadyDecided(row.outcome && row.outcome !== "approving" ? row.outcome : "you approved it", at);
    case "declined": return alreadyDecided("you declined it", at);
    case "expired": return alreadyDecided(row.outcome || "That request ran out of time. Ask the assistant again if you still want it", at ?? row.expires_at);
    case "failed": return alreadyDecided(row.outcome || "That was approved but the change could not be made", at);
    default: return "That was already answered.";
  }
}

/** A waiting ask whose setting is already as it asked (changed another way, or
 *  by a copy of the same ask) closes, so its card stops offering it. Returns
 *  whether it closed. */
export async function closeIfAlreadyOn(row: SettingRequestRow, deps: SettingDeps = realSettingDeps): Promise<boolean> {
  if (row.status !== "waiting") return false;
  const def = (deps.defs ?? SETTINGS)[row.setting];
  if (!def) return false;
  const on = await def.isOn(row.org_id, { kind: row.connection_kind, id: row.connection_id }, { userId: row.user_id, args: row.args }).catch(() => false);
  if (!on) return false;
  const label = isAssistantSettingId(row.setting) ? ASSISTANT_SETTINGS[row.setting].alreadyOn : null;
  const won = await meta
    .updateTable("assistant_setting_requests")
    .set({ status: "expired", outcome: label ?? "That setting was already as it asked, changed another way. Nothing more to do.", decided_at: new Date() })
    .where("id", "=", row.id).where("status", "=", "waiting")
    .returning(["notification_id"])
    .executeTakeFirst();
  if (won) await settleCard(won.notification_id, row.org_id, row.user_id);
  return !!won;
}
registerSettingAskCloser((row) => closeIfAlreadyOn(row as unknown as SettingRequestRow));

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
  return { ok: true, message: won.setting === "registered-change" ? "Declined. Nothing changed." : `Declined. ${won.connection_name} stays as it was.` };
}

/** Approve: change the setting as the person, once. */
export async function approveSettingRequest(id: string, orgId: string, userId: string, deps: SettingDeps = realSettingDeps, given: Proof = {}, ownerInput?: OwnerSettingInput): Promise<Answer> {
  if (!(await deps.person())) return { ok: false, message: NOT_A_PERSON };
  const got = await load(id, orgId, userId);
  if ("refusal" in got) return { ok: false, message: got.refusal };
  const now = deps.now();
  if (await lapseIfOld(got.row, now)) return { ok: false, message: alreadyAnswered({ ...got.row, status: "expired" }) };
  if (got.row.status !== "waiting") return { ok: false, message: alreadyAnswered(got.row) };
  const def = (deps.defs ?? SETTINGS)[got.row.setting];
  if (!def) return { ok: false, message: "That setting is not one an assistant may ask for any more." };
  if (await closeIfAlreadyOn(got.row, deps)) return { ok: false, message: alreadyDecided("that setting is already as it asked, changed another way, so nothing was changed", new Date()) };
  if (!roleMeets(await deps.roleOf(orgId, userId), def.approver)) return { ok: false, message: def.approver === "owner" ? "Only the workspace owner can allow this." : def.approver === "admin" ? "Only a workspace connection manager can allow this." : "Only a member of this workspace can allow this." };

  const proof: Proof = { signedInAt: currentActor()?.signedInAt ?? null, ...given };
  const unproven = def.proof ? await def.proof(userId, proof, now) : null;
  if (unproven) return { ok: false, message: unproven.message, code: unproven.code };
  const steps = got.row.setting === "action-sequence" ? got.row.args?.steps as PinnedStep[] : null;
  if (steps) {
    const missing = settingStepsInputNeeded(steps, ownerInput);
    if (missing) return { ok: false, message: missing, code: "owner_input_needed" };
  }

  const claimed = await meta
    .updateTable("assistant_setting_requests")
    .set({ status: "approved", outcome: "approving", decided_at: now })
    .where("id", "=", id).where("status", "=", "waiting").where("expires_at", ">", now)
    .returningAll()
    .executeTakeFirst();
  if (!claimed) return { ok: false, message: "That was already answered, or ran out of time." };
  const row = claimed as unknown as SettingRequestRow;
  if (steps) {
    const approver = steps.some((step) => step.action_id === "platform:make-api-token") ? await meta.selectFrom("users").select("display_name").where("id", "=", userId).executeTakeFirst() : null;
    const executionInput = ownerInput ? { ...ownerInput, now: deps.now, provenance: {
      kind: "requested-token" as const, request_id: row.id, asked_by: row.connection_name, asked_at: new Date(row.created_at).toISOString(),
      asker_user_id: row.user_id, asker_door: String(row.args?.asker_door ?? `${row.connection_kind}:${row.connection_id}`),
      approved_by: userId, approved_name: approver?.display_name ?? "Workspace owner", approved_at: now.toISOString(), reason: null,
    } } : undefined;
    const done = await applySettingSteps(orgId, userId, steps, executionInput, async (ran) => {
      await meta.updateTable("assistant_setting_requests").set({ outcome: `Ran steps ${ran.join(", ")}. The remaining steps have not finished; they will never be retried automatically.` }).where("id", "=", id).execute();
    }).catch(() => ({ ok: false, summary: "The steps did not finish. Check Configuration before asking again; no steps will be retried.", owner_results: [] }));
    await meta.updateTable("assistant_setting_requests").set({ status: done.ok ? "approved" : "failed", outcome: done.summary }).where("id", "=", id).execute();
    await settleCard(row.notification_id, orgId, userId, now);
    await log(row, userId, done.summary);
    return { ok: done.ok, message: done.summary, owner_results: done.owner_results };
  }
  const done = await def.apply(orgId, userId, { kind: row.connection_kind, id: row.connection_id }, row.args, proof).catch((err: Error) => ({ ok: false as const, message: err.message }));
  if (!done.ok) {
    await meta.updateTable("assistant_setting_requests").set({ status: "failed", outcome: done.message.slice(0, 500) }).where("id", "=", id).execute();
    await settleCard(row.notification_id, orgId, userId, now);
    await log(row, userId, `not changed: ${done.message}`);
    return { ok: false, message: done.message };
  }
  await meta.updateTable("assistant_setting_requests").set({ outcome: done.summary }).where("id", "=", id).execute();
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

/** Does approving this setting want the owner's password or a fresh sign-in? */
export function settingNeedsProof(setting: string): boolean {
  return !!SETTINGS[setting]?.proof;
}

/** A press through the action door. One that wants proof counts only from the
 *  request's own notice: somebody else's button or automation could otherwise
 *  borrow an owner who has just signed in. */
export async function approveSettingPress(id: string, orgId: string, userId: string): Promise<Answer> {
  const row = /^[0-9a-f-]{36}$/i.test(id) ? await meta.selectFrom("assistant_setting_requests").select("setting").where("id", "=", id).where("org_id", "=", orgId).executeTakeFirst() : undefined;
  if (row && SETTINGS[row.setting]?.ownNoticeOnly) {
    const press = currentNoticePress();
    const n = press ? await meta.selectFrom("notifications").select(["org_id", "entity_type", "entity_id"]).where("id", "=", press).executeTakeFirst() : undefined;
    if (!n || n.org_id !== orgId || n.entity_type !== SETTING_REQUEST_SUBJECT || n.entity_id !== id) return { ok: false, message: "Answer this on its own notification or on the approvals page." };
  }
  return approveSettingRequest(id, orgId, userId);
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
      what: isAssistantSettingId(r.setting) ? `${ASSISTANT_SETTINGS[r.setting].label}${r.subject ? `: ${r.subject}` : ""}` : r.setting,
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

export function registerSettingRecovery(): void {
  // SAYS-WHY: finishes a change a person already approved; the approval and the change are its history lines.
  platform().sweeps.register({
    name: "platform.setting-change-recovery", everyMs: 60_000,
    candidates: async (ids) => {
      const rows = await meta.selectFrom("assistant_setting_requests").select("org_id")
        .where("setting", "=", "registered-change").where("status", "=", "approved").where("outcome", "=", "approving").execute();
      return ids.filter((id) => rows.some((row) => row.org_id === id));
    },
    visit: async ({ orgId }) => {
      const rows = await meta.selectFrom("assistant_setting_requests").selectAll().where("org_id", "=", orgId)
        .where("setting", "=", "registered-change").where("status", "=", "approved").where("outcome", "=", "approving").execute();
      for (const row of rows) {
        const done = await SETTINGS["registered-change"].apply(orgId, row.user_id, { kind: row.connection_kind, id: row.connection_id }, row.args as SettingArgs | null);
        await meta.updateTable("assistant_setting_requests").set({ outcome: done.ok ? done.summary : done.message, status: done.ok ? "approved" : "failed" }).where("id", "=", row.id).execute();
        await settleCard(row.notification_id, orgId, row.user_id);
      }
    },
  });
}

/** An action the invoke door refused an assistant: left for its person when
 *  the call quotes their words, said how when it does not. The refusal stands
 *  either way, and a failure here never changes it. */
export async function leaveRunRequest(
  asker: { orgId: string; userId: string; aiDoor?: string | null; apiTokenId?: string | null },
  door: { body: { error: Record<string, unknown> } },
  call: { actionId: string; args?: Record<string, unknown>; entityKind?: string | null; entityId?: string | null; authorization?: { words?: unknown; request_id?: unknown } | null },
): Promise<void> {
  const error = door.body.error;
  const forAPerson = error.code === "needs_a_person" || (error.code === "token_access" && !!asker.aiDoor);
  if (!asker.aiDoor || !forAPerson) return;
  try {
    if (await notAskable(call.actionId, call.args ?? null)) return;
    if (!text(call.authorization?.words)) {
      error.message = `${String(error.message ?? "")} ${RUN_ASK_HOW}`.trim();
      return;
    }
    const raised = await raiseSettingRequests(
      { orgId: asker.orgId, userId: asker.userId, assistant: asker.aiDoor, apiTokenId: asker.apiTokenId ?? null },
      { settings: [personSettingAction(call.actionId) ? "action-sequence" : "run-action"], words: call.authorization?.words, request_id: call.authorization?.request_id, args: personSettingAction(call.actionId) ? { steps: [{ action_id: call.actionId, action_args: call.args ?? {} }] } : { action_id: call.actionId, action_args: call.args ?? {}, entity_kind: call.entityKind, entity_id: call.entityId } },
    );
    const left = raised.ok ? raised.items[0] : undefined;
    error.message = raised.ok ? raised.message : `${String(error.message ?? "")} It was not asked for either: ${raised.message}`;
    if (left?.id) {
      error.request_id = left.id;
      error.request_expires_at = left.expires_at;
    }
  } catch (err) {
    console.warn(`[assistant-setting-requests] could not leave ${call.actionId} for its person: ${(err as Error).message}`);
  }
}
