// Telling an owner what assistants are waiting on, without a push for each.
//
// Both kinds of request an assistant leaves (a print it was refused starting,
// a setting it asks to change) end up here. One request alone is a card with
// its own two buttons. As soon as a second is waiting while the first is still
// unanswered, the one notification the owner already has becomes
// "N requests waiting" and opens the approvals page, and the earlier cards
// stop being separate notifications: a pile-up is one push, not one each.
// Requests raised together are all inserted before the owner is told, so a
// group of three sends one.

import { meta } from "../db/meta.js";
import { dispatch } from "./notifications.js";
import { announceNotificationChange } from "./notification-stream.js";
import {
  BED_REQUEST_DECLINE_LABEL,
  BED_REQUEST_START_LABEL,
  bedRequestAsks,
  START_REQUEST_DECLINE_ACTION,
  START_REQUEST_START_ACTION,
  START_REQUEST_SUBJECT,
} from "@cobblr/platform-contract/assistant-start";
import {
  APPROVALS_PATH,
  ASSISTANT_SETTINGS,
  SETTING_REQUEST_APPROVE_ACTION,
  SETTING_REQUEST_DECLINE_ACTION,
  SETTING_REQUEST_SUBJECT,
  isAssistantSettingId,
} from "@cobblr/platform-contract/assistant-settings";

export const START_REQUESTED_EVENT = "platform.assistant.start_requested";
const SETTING_REQUESTED_EVENT = "platform.assistant.setting_requested";
const REQUESTS_WAITING_EVENT = "platform.assistant.requests_waiting";

export type RequestKind = "start" | "setting";
interface Waiting {
  kind: RequestKind;
  id: string;
  notification_id: string | null;
}

/** Every request still waiting for this person in this workspace, either kind. */
export async function waitingFor(orgId: string, userId: string, now: Date): Promise<Waiting[]> {
  const starts = await meta
    .selectFrom("assistant_start_requests")
    .select(["id", "notification_id"])
    .where("org_id", "=", orgId).where("user_id", "=", userId).where("status", "=", "waiting").where("expires_at", ">", now)
    .execute();
  const settings = await meta
    .selectFrom("assistant_setting_requests")
    .select(["id", "notification_id"])
    .where("org_id", "=", orgId).where("user_id", "=", userId).where("status", "=", "waiting").where("expires_at", ">", now)
    .execute();
  return [
    ...starts.map((r): Waiting => ({ kind: "start", id: r.id, notification_id: r.notification_id })),
    ...settings.map((r): Waiting => ({ kind: "setting", id: r.id, notification_id: r.notification_id })),
  ];
}

async function pointAt(rows: Waiting[], notificationId: string): Promise<void> {
  const starts = rows.filter((r) => r.kind === "start").map((r) => r.id);
  const settings = rows.filter((r) => r.kind === "setting").map((r) => r.id);
  if (starts.length) await meta.updateTable("assistant_start_requests").set({ notification_id: notificationId }).where("id", "in", starts).execute();
  if (settings.length) await meta.updateTable("assistant_setting_requests").set({ notification_id: notificationId }).where("id", "in", settings).execute();
}

const pileText = (n: number) => `${n} request${n === 1 ? " is" : "s are"} waiting for your yes from your AI assistants. Open the approvals page to approve or decline them together.`;

function pileCard(n: number) {
  return { heading: `${n} request${n === 1 ? "" : "s"} waiting`, body: `${pileText(n)}\n\nNothing changes and nothing starts until you approve it there.` };
}

/** Tell the owner about what is waiting. Call it once after raising however
 *  many requests, never once per request. Never throws: the request stands. */
export async function tellTheOwner(orgId: string, userId: string, now: Date = new Date()): Promise<void> {
  try {
    const waiting = await waitingFor(orgId, userId, now);
    if (!waiting.length) return;
    const ids = [...new Set(waiting.map((w) => w.notification_id).filter((x): x is string => !!x))];
    const live = ids.length
      ? await meta.selectFrom("notifications").select("id").where("id", "in", ids).where("read_at", "is", null).orderBy("created_at", "asc").execute()
      : [];
    if (waiting.length === 1) {
      if (live.length) return;
      await sendLone(orgId, userId, waiting[0]!);
      return;
    }
    if (live.length) {
      const keep = live[0]!.id;
      await meta
        .updateTable("notifications")
        .set({
          event_type: REQUESTS_WAITING_EVENT,
          entity_type: null,
          entity_id: null,
          message: pileText(waiting.length),
          link_url: APPROVALS_PATH,
          priority: "high",
          // jsonb-object-ok: one small document, written once per change.
          // jsonb-replace-ok: the whole card is this notification's own, rewritten as one.
          card: JSON.stringify(pileCard(waiting.length)) as never,
          actions: null as never,
          read_at: null,
        })
        .where("id", "=", keep)
        .execute();
      const others = live.slice(1).map((l) => l.id);
      if (others.length) await meta.updateTable("notifications").set({ read_at: new Date() }).where("id", "in", others).where("read_at", "is", null).execute();
      await pointAt(waiting, keep);
      announceNotificationChange(userId, { kind: "new", id: keep });
      return;
    }
    const sent = await dispatch({
      orgId,
      userId,
      eventType: REQUESTS_WAITING_EVENT,
      message: pileText(waiting.length),
      priority: "high",
      link_url: APPROVALS_PATH,
      card: pileCard(waiting.length),
    });
    if (sent.notificationId) await pointAt(waiting, sent.notificationId);
  } catch (err) {
    console.warn(`[assistant-request-notices] could not tell the owner: ${(err as Error).message}`);
  }
}

async function sendLone(orgId: string, userId: string, w: Waiting): Promise<void> {
  if (w.kind === "start") {
    const r = await meta.selectFrom("assistant_start_requests").selectAll().where("id", "=", w.id).executeTakeFirst();
    if (!r) return;
    if (r.kind === "bed") {
      const message = bedRequestAsks(r.printer, r.file);
      const sent = await dispatch({
        orgId,
        userId,
        eventType: START_REQUESTED_EVENT,
        entityType: START_REQUEST_SUBJECT,
        entityId: r.id,
        message,
        priority: "high",
        link_url: APPROVALS_PATH,
        card: { heading: "A print is ready to start", body: `${message}\n\n${r.connection_name} asked for it on your word. Look at the bed first: it starts only if you press "${BED_REQUEST_START_LABEL}", and your press is your word that the bed is clear. It lapses in a day.` },
        actions: [
          { id: "start", label: BED_REQUEST_START_LABEL, action: START_REQUEST_START_ACTION, args: { request_id: r.id }, style: "primary" },
          { id: "dont", label: BED_REQUEST_DECLINE_LABEL, action: START_REQUEST_DECLINE_ACTION, args: { request_id: r.id }, style: "secondary" },
        ],
      });
      if (sent.notificationId) await pointAt([w], sent.notificationId);
      return;
    }
    const said = r.words ? ` The assistant says you said: “${r.words}”` : "";
    const message = `${r.connection_name} asked to start ${r.file} on ${r.printer}. Start it?${said}`;
    const sent = await dispatch({
      orgId,
      userId,
      eventType: START_REQUESTED_EVENT,
      entityType: START_REQUEST_SUBJECT,
      entityId: r.id,
      message,
      priority: "high",
      link_url: APPROVALS_PATH,
      card: { heading: "An assistant wants to start a print", body: `${message}\n\nStart only when the bed is clear. It lapses in 30 minutes, and nothing starts unless you tap Start.` },
      actions: [
        { id: "start", label: "Start", action: START_REQUEST_START_ACTION, args: { request_id: r.id }, style: "primary" },
        { id: "dont", label: "Don't start", action: START_REQUEST_DECLINE_ACTION, args: { request_id: r.id }, style: "secondary" },
      ],
    });
    if (sent.notificationId) await pointAt([w], sent.notificationId);
    return;
  }
  const r = await meta.selectFrom("assistant_setting_requests").selectAll().where("id", "=", w.id).executeTakeFirst();
  if (!r || !isAssistantSettingId(r.setting)) return;
  const message = `${ASSISTANT_SETTINGS[r.setting].asks(r.connection_name, r.args)} Your words: “${r.words}”`;
  const sent = await dispatch({
    orgId,
    userId,
    eventType: SETTING_REQUESTED_EVENT,
    entityType: SETTING_REQUEST_SUBJECT,
    entityId: r.id,
    message,
    priority: "high",
    link_url: APPROVALS_PATH,
    card: { heading: "An assistant asks to change a setting", body: `${message}\n\nNothing changes unless you approve it. The words are the assistant's report of what you said; they cannot be checked as yours.` },
    actions: r.setting === "action-sequence" ? [
      { id: "decline", label: "Decline", action: SETTING_REQUEST_DECLINE_ACTION, args: { request_id: r.id }, style: "secondary" },
    ] : [
      { id: "approve", label: "Approve", action: SETTING_REQUEST_APPROVE_ACTION, args: { request_id: r.id }, style: "primary" },
      { id: "decline", label: "Decline", action: SETTING_REQUEST_DECLINE_ACTION, args: { request_id: r.id }, style: "secondary" },
    ],
  });
  if (sent.notificationId) await pointAt([w], sent.notificationId);
}

/** A request was answered or lapsed: its notification is read once nothing
 *  waiting still stands behind it, and a pile says how many are left. */
export async function settleCard(notificationId: string | null, orgId: string, userId: string, now: Date = new Date()): Promise<void> {
  if (!notificationId) return;
  try {
    const left = (await waitingFor(orgId, userId, now)).filter((w) => w.notification_id === notificationId);
    if (!left.length) {
      await meta.updateTable("notifications").set({ read_at: new Date() }).where("id", "=", notificationId).where("read_at", "is", null).execute();
      return;
    }
    const pile = await meta.selectFrom("notifications").select("event_type").where("id", "=", notificationId).executeTakeFirst();
    if (pile?.event_type === REQUESTS_WAITING_EVENT) {
      await meta
        .updateTable("notifications")
        // jsonb-object-ok: one small document, written once per change.
        // jsonb-replace-ok: the whole card is this notification's own, rewritten as one.
        .set({ message: pileText(left.length), card: JSON.stringify(pileCard(left.length)) as never })
        .where("id", "=", notificationId)
        .execute();
    }
  } catch (err) {
    console.warn(`[assistant-request-notices] could not settle a card: ${(err as Error).message}`);
  }
}
