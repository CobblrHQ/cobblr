import { storeNotice, type NoticePart, type NoticeOrigin } from "./notice-claims.js";
import { holdLateNotice } from "./late-notices.js";
import type { NoticeObservation } from "@cobblr/platform-contract/notifications";
// Notification dispatcher. Modules call dispatch(); this writes the
// notification row, looks up the user's enabled channels for the
// event type, fans out, and updates delivered_via on success.
//
// Channel registry is process-static — channels can't be added at
// runtime (and don't need to be in Phase 0).

import { defaultFor, workspaceDefaults } from "./notification-defaults.js";
import { isCapped, notePaused, takeSendSlot } from "./channel-send-cap.js";
import { sql } from "kysely";
import { meta } from "../db/meta.js";
import { currentBecause, currentChainId, startedChainId } from "../lib/request-context.js";
import { explain } from "./explain.js";
import { orgMemberIds } from "./memberships.js";
import { inAudience } from "./notification-audience.js";
import { isMember } from "@cobblr/platform-contract/membership";
import { env } from "../env.js";
import { inAppChannel } from "./channels/in-app.js";
import { browserPushChannel } from "./channels/browser-push.js";
import { discordChannel } from "./channels/discord.js";
import { discordDmChannel, discordDmPayload } from "./channels/discord-dm.js";
import { slackChannel } from "./channels/slack.js";
import { webhookChannel } from "./channels/webhook.js";
import { emailChannel } from "./channels/email.js";
import { smsChannel } from "./channels/sms.js";
import type { Channel, NotificationCard } from "./channels/types.js";
import type { NotificationAction } from "../db/schema.js";
import type { NotificationChannel, NotificationPriority } from "../db/schema.js";
import { settleForDisplay, type Settled } from "./notification-subjects.js";
import { announceNotificationChange } from "./notification-stream.js";
// Registers the approval request as a subject whose cards settle; imported
// here so every inbox read has it, whatever else the process has loaded.
import "./approval-subject.js";
import "./room-question-subject.js";
import "./ai-held-change-subject.js";
import "./assistant-start-request-subject.js";
import { hasAuthEmailSender, sendAuthEmail } from "./hosted-seams.js";
import { sendDiscordDm, dmOutcome, dmResultUnverifies } from "./discord-bot-trigger.js";
import { canDeliverDiscordDm, discordConnectionState } from "./discord-connection.js";
import type { DeliveryOutcomes } from "@cobblr/platform-contract/delivery-outcome";
import { type AttentionDeclaration, type NotificationDestination } from "@cobblr/platform-contract";
import { deliverInboxChannels, saveInboxNotice } from "./notification-inbox.js";
import { heldInside, hiddenFrom, hiddenForUser } from "./record-access.js";
import { linkForAskingNotice } from "./asking-notice-link.js";
import { defaultEnabled, tierOf, type PrefChannel } from "./notification-catalog.js";
import { storedPictureId } from "./notification-picture.js";
import { fallbackChannels } from "./dispatch-fallback.js";
import {
  shouldDefer,
  windowsFor,
  windowFor,
  enqueueDeferred,
  winningSubscription,
  type TriggeredBy,
} from "./delivery-windows.js";
import { decodeKeysetCursor } from "@cobblr/platform-contract/keyset-cursor";
import { pushDevicesFor, pushSettingsFor } from "./push-delivery.js";
import { channelsOffFor } from "./push-handoff.js";
import { applyKindChoice, kindChoiceFor } from "./notification-kind-choice.js";
import { heldForQuietHours, privatePushLine, worthAPush, type PushSettings } from "./push-policy.js";

// Exported so the delivery sweeper flushes through the SAME adapters a live
// send uses. A second registry would drift the moment a channel is added.
export const REGISTRY: Record<NotificationChannel, Channel | undefined> = {
  in_app: inAppChannel,
  browser_push: browserPushChannel,
  email: emailChannel,
  discord: discordChannel,
  discord_dm: discordDmChannel,
  webhook: webhookChannel,
  slack: slackChannel,
  sms: smsChannel,
};

/** Ordering for the min_priority threshold. low < normal < high < urgent. */
const PRIORITY_ORDER: Record<NotificationPriority, number> = {
  low: 0,
  normal: 1,
  high: 2,
  urgent: 3,
};

/** True if `notif >= threshold` on the priority ladder. */
function meetsThreshold(
  notifPriority: NotificationPriority,
  threshold: NotificationPriority,
): boolean {
  return PRIORITY_ORDER[notifPriority] >= PRIORITY_ORDER[threshold];
}

export type DispatchParams = NotificationDestination & AttentionDeclaration & {
  observation?: NoticeObservation;
  idempotencyKey?: string;
  lateParts?: NoticePart[];
  origins?: NoticeOrigin[];
  retryIncomplete?: boolean;
  orgId: string;
  userId: string;
  eventType: string;
  message: string;
  module?: string;
  entityType?: string;
  entityId?: string;
  /** Routing knob. Subscriptions with min_priority above this won't
   *  fire. Default 'normal' so a module that emits without thinking
   *  about urgency lands in the standard "I care if I'm at the
   *  computer" tier. */
  priority?: NotificationPriority;
  payload?: unknown;
  /** What the reader can do about it, offered right in the message. Channels
   *  render them however they can; one that cannot ignores them, so `message`
   *  must still stand alone. */
  actions?: NotificationAction[];
  /** Substance behind the one-liner, for channels that can render a card. */
  card?: NotificationCard;
  /** A picture of what it is about (the record's `image_path`); kept only when
   *  it is a stored file. See notification-picture.ts. */
  picture?: { path: string; alt?: string };
  /** The message or card carries a person's private content (a personal
   *  document, a secret field): a push shows a generic line and the link. */
  private?: boolean;
};

export interface DispatchResult {
  notificationId: string;
  deliveredVia: NotificationChannel[];
}

async function noteNotificationDecision(p: DispatchParams, rule: string, leftAlone: boolean): Promise<void> {
  const refs = p.module && p.entityType && p.entityId
    ? [{ module: p.module, entityType: p.entityType, entityId: p.entityId }]
    : (p.subjects ?? []).map((subject) => {
      const [module, entityType] = subject.kind.split(":");
      return { module: module!, entityType: entityType!, entityId: subject.id };
    });
  const unique = new Map(refs.map((ref) => [`${ref.module}:${ref.entityType}:${ref.entityId}`, ref]));
  for (const ref of unique.values()) {
    await explain({ orgId: p.orgId, ref, said: leftAlone ? "A message was held back." : "A message was prepared.",
      because: { rule: currentBecause()?.rule ?? rule, ledTo: [rule], leftAlone, subject: `notice:${p.eventType}` } });
  }
}

/** Asked for on purpose and not sent again: that is part of why nothing arrived. */
async function noteRepeat(p: DispatchParams): Promise<void> {
  if (!startedChainId() || !p.module || !p.entityType || !p.entityId) return;
  await explain({ orgId: p.orgId, ref: { module: p.module, entityType: p.entityType, entityId: p.entityId }, said: "A message was not sent again.", because: { rule: "The same message had been sent before.", leftAlone: true, subject: `again:${p.eventType}` } })
    .catch((err) => console.error("[notify] noting a repeat failed:", (err as Error).message));
}

export async function dispatch(p: DispatchParams): Promise<DispatchResult> {
  if (p.retryIncomplete && !p.idempotencyKey) throw new Error("Retryable delivery needs an idempotency key");
  const priority: NotificationPriority = p.observation?.urgency === "safety" ? "urgent" : p.priority ?? "normal";

  // 0. A dispatch() notification is WORKSPACE-scoped (it is filed under a
  //    specific org and carries that workspace's content). It must reach only
  //    people who are CURRENTLY members of that workspace. The in-app read
  //    paths already enforce this by joining org_memberships (see
  //    listForUserAcrossOrgs), so a removed member never sees the bell — but
  //    the PUSH channels do not read through that join, so a user removed from
  //    a workspace who still has follow/mention/speaker rows kept getting that
  //    workspace's comment content over Discord (audit M-EXMEMBER). Intersect
  //    the audience with live membership before writing or fanning out anything.
  //
  //    notifyAccount() below is deliberately NOT gated here: it is ACCOUNT
  //    scoped (sign-in, billing, feedback replies) and reaches a person about
  //    their account regardless of any workspace, so membership is irrelevant
  //    to it.
  const members = await orgMemberIds(p.orgId);
  if (!isMember(p.userId, members)) {
    return { notificationId: "", deliveredVia: [] };
  }
  // 0b. And only people this KIND is for, per the workspace's own setting
  //     (notification-audience.ts): everyone by default, the owners, or a
  //     chosen few. Decided here rather than in the emitters, because nine of
  //     them fan out over the member list and a tenth would too; the one door
  //     every workspace notification passes through is this one.
  if (!(await inAudience(p.orgId, p.eventType, p.userId))) {
    await noteNotificationDecision(p, "This notification kind goes only to the workspace's chosen audience.", true);
    return { notificationId: "", deliveredVia: [] };
  }

  // 0c. And never about a record this person may not open.
  const inherited = (p.subjects ?? []).map((subject) => subject.id);
  // A summary of late updates is about every record its parts are about.
  const gathered = (p.lateParts ?? []).flatMap((part) => part.about ?? []);
  const sourceIds = [...new Set([...(p.entityId ? [p.entityId] : []), ...inherited, ...gathered])];
  if (sourceIds.length && (await hiddenFrom(p.orgId, p.userId, sourceIds)).size > 0) {
    return { notificationId: "", deliveredVia: [] };
  }

  if (p.triggeredBy === "schedule" && (p.subjects?.length ?? 0) === 0) {
    // The type asks for the list; an empty one is a producer that has nothing
    // to say about, and saying it anyway is how the same fact arrives twice.
    throw new Error(`a scheduled notification (${p.eventType}) names no subject`);
  }
  if (p.observation?.kind === "late" && p.observation.urgency === "ordinary") {
    return { notificationId: await holdLateNotice("workspace", p), deliveredVia: [] };
  }

  // A notice with buttons asks a question, and a tap on it opens the place
  // that answers it, never the dashboard (#9995, asking-notice-link.ts).
  const questionLink = linkForAskingNotice(p);
  if (questionLink) p = { ...p, link_url: questionLink, no_link_reason: undefined } as DispatchParams;
  // 2. Resolve which subscriptions to fire. We pull both exact-match
  //    (event_type = eventType) and wildcard ('*') rows. Then:
  //      a. drop disabled rows
  //      b. drop rows whose min_priority is above this notification's
  //         priority (the urgency threshold)
  //      c. dedup so a (channel, eventType-exact) and (channel,
  //         wildcard) pair only fires the channel once — exact wins.
  //    No subscriptions at all → fall back to ACCOUNT prefs, per the policy
  //    in dispatch-fallback.ts (in_app always; discord_dm when the person
  //    wants it and the event clears DM_FLOOR; email never). An explicit
  //    `enabled=false` row suppresses a channel that would otherwise
  //    default-on.
  //
  //    This line used to read "default to in_app only (legacy behaviour
  //    preserved)", and stayed there after dispatch-fallback.ts replaced that
  //    rule 40 lines below. Someone reading top-down concluded from it that a
  //    module notification could never reach Discord, and said so out loud
  //    (2026-08-24). A stale comment above live code is worse than no comment:
  //    it is believed.
  const subs = await meta
    .selectFrom("notification_subscriptions")
    .select(["channel", "enabled", "min_priority", "event_type", "config"])
    .where("user_id", "=", p.userId)
    .where("org_id", "=", p.orgId)
    .where((eb) =>
      eb.or([
        eb("event_type", "=", p.eventType),
        eb("event_type", "=", "*"),
      ]),
    )
    .execute();

  // Exact-match rows take precedence over wildcard for the same
  // (user, org, channel). Build a per-channel "the row that wins"
  // map: prefer event_type === p.eventType over event_type === '*'.
  const winningByChannel = new Map<
    NotificationChannel,
    typeof subs[number]
  >();
  // The held send asks the same question when it flushes (#7074).
  for (const channel of new Set(subs.map((s) => s.channel))) {
    const won = winningSubscription(subs.filter((s) => s.channel === channel), p.eventType);
    if (won) winningByChannel.set(channel, won);
  }

  const effective: Array<{
    channel: NotificationChannel;
    config: unknown;
  }> = [];
  for (const s of winningByChannel.values()) {
    if (!s.enabled) continue;
    if (!meetsThreshold(priority, s.min_priority)) continue;
    effective.push({ channel: s.channel, config: s.config });
  }

  // Nothing said about this workspace at all → fall back to what the person
  // has said ACCOUNT-wide. Used to be a hardcoded in_app, which meant somebody
  // could verify Discord and still get nothing for anything a module sent.
  //
  // in_app is unchanged and unconditional. Discord rides along when they want
  // it. Email never does — see dispatch-fallback.ts for why that one would
  // hurt.
  // The windows are read HERE rather than in step 2b, because "has this person
  // batched that channel" is now part of deciding whether the channel is
  // reachable at all: email is mailed one message a day or not at all.
  const windows = await windowsFor(meta as never, p.userId);
  const triggeredBy: TriggeredBy = p.triggeredBy ?? "activity";
  const batched = new Set(
    [...windows.entries()]
      .filter(([, w]) => windowFor(w, triggeredBy).mode === "daily")
      .map(([channel]) => channel),
  );

  if (effective.length === 0 && subs.length === 0) {
    const prefs = await resolveAccountPrefs(p.userId, p.eventType);
    for (const channel of fallbackChannels(prefs, priority, batched)) {
      effective.push({ channel, config: null });
    }
  }

  // 1b. A channel the person turned off for their workspace updates (#7070,
  //     usually when they turned push on) gets nothing, whatever a binding or
  //     an account default says.
  const off = await channelsOffFor(p.userId);
  if (off.size) effective.splice(0, effective.length, ...effective.filter((e) => !off.has(e.channel)));

  // The workspace's default for its urgent and high events (#6909), for a
  // member who has chosen no channel in this workspace at all: one who has set
  // anything here has chosen, so a channel they turned off stays off.
  if (priority === "urgent" || priority === "high") {
    const fallback = defaultFor(await workspaceDefaults(p.orgId), priority);
    if (fallback && !effective.some((e) => e.channel === fallback)) {
      const chose = await meta.selectFrom("notification_subscriptions").select("id").where("user_id", "=", p.userId).where("org_id", "=", p.orgId).limit(1).executeTakeFirst();
      if (!chose) effective.push({ channel: fallback, config: null });
    }
  }

  // 2a. Push (#5267) is a person's, across their devices, not a workspace's: a
  //     person who turned it on for a device hears about whatever crosses
  //     their push threshold (high and urgent by default; the bell keeps the
  //     rest). A binding this workspace has for browser_push, enabled or not,
  //     decides instead: it was set on purpose.
  let pushSettings: PushSettings | null = null;
  if (!winningByChannel.has("browser_push") && !effective.some((e) => e.channel === "browser_push")) {
    const devices = await pushDevicesFor(p.userId, p.orgId);
    if (devices.length > 0) {
      pushSettings = await pushSettingsFor(p.userId);
      if (worthAPush(priority, pushSettings)) effective.push({ channel: "browser_push", config: null });
    }
  }

  // 2a'. The person's own choice for this KIND (#9949) is the last word on
  //     their own optional channels (phone push, Discord messages): one they
  //     did not list is dropped, one they listed is added when they can
  //     receive on it, whatever the priority defaults above decided.
  const kindChoice = await kindChoiceFor(p.userId, p.eventType);
  if (kindChoice) {
    const can = {
      browser_push: kindChoice.includes("browser_push") && !off.has("browser_push") && (await pushDevicesFor(p.userId, p.orgId)).length > 0,
      discord_dm: kindChoice.includes("discord_dm") && !off.has("discord_dm") && canDeliverDiscordDm(await meta.selectFrom("discord_connections").select(["discord_user_id", "verified", "verified_app_id"]).where("user_id", "=", p.userId).executeTakeFirst()),
    };
    effective.splice(0, effective.length, ...applyKindChoice(effective, kindChoice, can));
  }

  // A record that stays in the workspace is told of only inside it: the bell,
  // and a push that says no more than that there is something to look at.
  if (sourceIds.length && effective.length && (await heldInside(p.orgId, sourceIds)).size > 0) {
    const inside = effective.filter((e) => e.channel === "in_app" || e.channel === "browser_push");
    effective.splice(0, effective.length, ...(inside.length ? inside : [{ channel: "in_app" as const, config: null }]));
    p = { ...p, private: true };
  }

  // A row is inbox delivery, so a binding rejected by enablement or priority
  // must also suppress storage when no other channel needs the row.
  const inAppMuted = winningByChannel.has("in_app") && !effective.some((e) => e.channel === "in_app");
  if (inAppMuted && effective.length === 0) return { notificationId: "", deliveredVia: [] };
  const pictureId = p.picture ? storedPictureId(p.picture.path) : null;
  const picture = pictureId ? { file_id: pictureId, ...(p.picture?.alt ? { alt: p.picture.alt.slice(0, 200) } : {}) } : null;
  // 1. Insert the notification row before any channel runs, so it exists in the
  //    DB even if every channel fails. delivered_via starts empty. It is written
  //    once the subscriptions are known (below), because a kind the person
  //    turned off for the in-app inbox must not arrive in it (#7843).
  const saved = await saveInboxNotice(meta, p, async (trx, notice, notificationId) => {
    p = notice;
    return trx.insertInto("notifications")
    .values({
      id: notificationId,
      dedupe_key: notice.idempotencyKey ?? null,
      ...(notice.origins?.length ? { origins: JSON.stringify(notice.origins) } : {}),
      org_id: notice.orgId,
      user_id: notice.userId,
      event_type: notice.eventType,
      module_name: notice.module ?? null,
      entity_type: notice.entityType ?? null,
      entity_id: notice.entityId ?? null,
      access_subjects: sourceIds,
      message: notice.message,
      link_url: notice.link_url ?? null,
      priority,
      // Stored for the same reason as `actions` below: the bell reads the row,
      // and a card that only ever existed in flight left the app's own inbox
      // saying "something happened" while the Discord DM showed what.
      // jsonb-object-ok: one small document, written once at dispatch.
      card: notice.card ? (JSON.stringify(notice.card) as never) : null,
      // jsonb-object-ok: the stored file's id and its description, written once at dispatch.
      picture: picture ? (JSON.stringify(picture) as never) : null,
      // Stored, not merely rendered: a press comes back carrying an ID, and
      // the action it maps to is read from HERE.
      //
      // `JSON.stringify(...) as never` is the house convention for a jsonb
      // ARRAY (lint:jsonb-array-writes): node-pg renders a JS array as a
      // Postgres array literal, which jsonb rejects at runtime while
      // typechecking perfectly.
      actions: (notice.actions?.length ? JSON.stringify(notice.actions) : null) as never,
      // Muted in-app but still carried by another channel: the row stays (that
      // channel's buttons and held sends read it) but raises no unread dot.
      read_at: inAppMuted ? new Date() : null,
      ...(currentChainId() ? { chain_id: currentChainId() } : {}),
    })
    .returning(["id", "delivered_via"])
    .executeTakeFirstOrThrow();
  });
  if (!saved.row) {
    if (saved.eventTold) await noteRepeat(p);
    else await noteNotificationDecision(p, "These subjects have already been included in today's message, so they were not sent again.", true);
    return { notificationId: saved.toldIn ?? "", deliveredVia: [] };
  }
  const inserted = saved.row;
  if (!saved.fresh && !p.retryIncomplete) {
    await noteRepeat(p);
    return { notificationId: inserted.id, deliveredVia: [] };
  }
  if (saved.replay) p = { ...p, message: saved.replay.message, card: saved.replay.card ?? undefined, actions: saved.replay.actions ?? undefined };
  const completed = new Set(inserted.delivered_via);
  if (saved.fresh) {
    sometimesPrune(p.userId);
    announceNotificationChange(p.userId, { kind: "new", id: inserted.id });
  }

  // 2b. Split the channels into "now" and "with the rest".
  //
  //     A delivery window is per (person, channel) and is about VOLUME; the
  //     min_priority above is per (person, event, channel) and is about
  //     relevance. Keeping them separate is what stops a person having to
  //     choose between hearing about something and being interrupted by it.
  //
  //     The notification row is already written (step 1), unconditionally, so
  //     the bell and the history never change shape because of a window. Only
  //     the push channels defer.
  // What became of each channel, for the person who asks. A retry adds to what the earlier try wrote.
  const outcomes: Record<string, string> = saved.fresh ? {} : { ...(await meta.selectFrom("notifications").select("outcomes").where("id", "=", inserted.id).executeTakeFirst())?.outcomes };
  const keepOutcomes = async (): Promise<void> => {
    // jsonb-object-ok: outcomes so far survive a restart before the next pass.
    await meta.updateTable("notifications").set({ outcomes: JSON.stringify(outcomes) }).where("id", "=", inserted.id).execute();
  };
  /** Channels still owed after this try; `retryIncomplete` asks for them again. */
  const owed = new Set<NotificationChannel>();
  const fanOut = async (chosen: typeof effective): Promise<void> => {
  const deferredChannels: string[] = [];
  const liveChannels: typeof effective = [];
  for (const e of chosen) {
    // An earlier try got this one out.
    if (completed.has(e.channel)) continue;
    if (shouldDefer(windows.get(e.channel), priority, e.channel, triggeredBy))
      deferredChannels.push(e.channel);
    // Quiet hours hold every push but urgent until they end; the sweeper sends
    // what waited as one push then.
    else if (e.channel === "browser_push" && heldForQuietHours(priority, (pushSettings ??= await pushSettingsFor(p.userId)), new Date()))
      deferredChannels.push(e.channel);
    else liveChannels.push(e);
  }
  for (const channel of deferredChannels) {
    try {
      await meta.transaction().execute(async (trx) => {
        await enqueueDeferred(trx as never, {
          user_id: p.userId,
          channel,
          notification_id: inserted.id,
          org_id: p.orgId,
          event_type: p.eventType,
          // A held push is sent later with no payload to say it was private, so
          // a private one waits with only the line it may show.
          message: channel === "browser_push" && p.private ? privatePushLine(p.eventType) : p.message,
          link_url: p.link_url ?? null,
          priority,
          triggered_by: triggeredBy,
        });
        await trx.updateTable("notifications").set({ delivered_via: [...completed, channel as NotificationChannel] }).where("id", "=", inserted.id).execute();
      });
      outcomes[channel] = "waiting";
      completed.add(channel as NotificationChannel);
    } catch (err) {
      // A bucket that cannot be written must not swallow the notification: fall
      // back to sending it now. Late and noisy beats lost.
      console.error(`[notify] deferring to ${channel} failed, sending now:`, err);
      liveChannels.push({ channel: channel as NotificationChannel, config: null });
    }
  }

  // 2c. The send cap (#6908): a channel that has sent its hour's worth holds
  //     the rest for its next digest, and the bell says so once. The bell is
  //     never capped. Counted per send, atomically, so a burst cannot race past.
  const sendNow: typeof liveChannels = [];
  for (const e of liveChannels) {
    if (!isCapped(e.channel)) {
      sendNow.push(e);
      continue;
    }
    const slot = await takeSendSlot(p.userId, e.channel);
    if (slot.allowed) {
      sendNow.push(e);
      continue;
    }
    try {
      await meta.transaction().execute(async (trx) => {
        await enqueueDeferred(trx as never, {
          user_id: p.userId,
          channel: e.channel,
          notification_id: inserted.id,
          org_id: p.orgId,
          event_type: p.eventType,
          message: e.channel === "browser_push" && p.private ? privatePushLine(p.eventType) : p.message,
          link_url: p.link_url ?? null,
          priority,
          triggered_by: triggeredBy,
        });
        await trx.updateTable("notifications").set({ delivered_via: [...completed, e.channel] }).where("id", "=", inserted.id).execute();
      });
      outcomes[e.channel] = "waiting";
      completed.add(e.channel);
      if (slot.firstOver) await notePaused({ orgId: p.orgId, userId: p.userId, channel: e.channel, slot });
    } catch (err) {
      outcomes[e.channel] ??= "refused";
      console.error(`[notify] holding over-cap ${e.channel} failed:`, err);
      owed.add(e.channel);
    }
  }
  liveChannels.splice(0, liveChannels.length, ...sendNow);

  // 3. Fan out in parallel. A failing channel doesn't take the others
  //    down with it. Channels not in the registry (or stubbed out)
  //    won't appear in delivered_via.
  const results = await deliverInboxChannels(meta, inserted.id, liveChannels.map((e) => e.channel), async (name) => {
    const channel = REGISTRY[name];
    if (!channel) return false;
    const config = liveChannels.find((e) => e.channel === name)?.config;
    return channel.deliver({
      notificationId: inserted.id,
      orgId: p.orgId,
      userId: p.userId,
      eventType: p.eventType,
      message: p.message,
      link_url: p.link_url ?? null,
      priority,
      subscriptionConfig: config,
      payload: p.payload,
      actions: p.actions ?? null,
      card: p.card ?? null,
      picture: picture ? { fileId: picture.file_id, alt: picture.alt } : null,
      private: p.private === true,
    });
  });

  for (const r of results) {
    (r.ok ? completed : owed).add(r.name);
    outcomes[r.name] = r.ok ? "accepted" : "refused";
  }
  await keepOutcomes();
  };

  // What goes to somebody as a Discord message goes to their registered phone too, and no more, unless they
  // chose what the phone gets (#10065).
  if (effective.some((e) => e.channel === "discord_dm") && !effective.some((e) => e.channel === "browser_push")
    && !kindChoice && !off.has("browser_push") && !winningByChannel.has("browser_push")
    && !shouldDefer(windows.get("discord_dm"), priority, "discord_dm", triggeredBy)
    && !(pushSettings ??= await pushSettingsFor(p.userId)).chosen
    && (await pushDevicesFor(p.userId, p.orgId)).length > 0
    && canDeliverDiscordDm(await meta.selectFrom("discord_connections").select(["discord_user_id", "verified", "verified_app_id"]).where("user_id", "=", p.userId).executeTakeFirst())) {
    effective.push({ channel: "browser_push", config: null });
  }

  // The phone then takes the message's place, unless the person asked for both: a choice for this kind, a
  // Discord binding here, or "Discord too". A push that does not go leaves the message to Discord.
  let phoneFirst = effective.some((e) => e.channel === "browser_push") && effective.some((e) => e.channel === "discord_dm")
    && !kindChoice?.includes("discord_dm") && winningByChannel.get("discord_dm")?.enabled !== true;
  if (phoneFirst) phoneFirst = (pushSettings ??= await pushSettingsFor(p.userId)).discord_too !== true;
  // Held counts as taken: it buzzes the phone when quiet hours, the window or the cap let it. Told on one of
  // the two is told: a later try for another channel does not repeat it on the other.
  const told = () => completed.has("browser_push") || completed.has("discord_dm");
  await fanOut(phoneFirst ? effective.filter((e) => e.channel !== "discord_dm" && (e.channel !== "browser_push" || !told())) : effective);
  if (phoneFirst && !told()) await fanOut(effective.filter((e) => e.channel === "discord_dm"));
  if (phoneFirst && told()) { owed.delete("browser_push"); owed.delete("discord_dm"); }
  if (phoneFirst && completed.has("browser_push") && !completed.has("discord_dm")) {
    outcomes.discord_dm = "on-phone";
    await keepOutcomes();
  }
  if (p.retryIncomplete && owed.size > 0) throw new Error("Notification delivery remains pending");
  const deliveredVia = [...completed];
  await noteNotificationDecision(p, effective.length ? "The saved delivery choices were applied; each recipient can read their own channel outcomes." : "No delivery channel was enabled for this notification.", !effective.length);
  return { notificationId: inserted.id, deliveredVia };
}

/** Fire a test invocation through exactly ONE subscription's
 *  channel, bypassing the dispatcher's full subscription scan + the
 *  notifications-table insert. Used by the per-row "test" button on
 *  /me/notification-channels so a user can validate their Discord
 *  webhook without spamming every other binding they've set up. */
export async function testOneBinding(
  bindingId: string,
  userId: string,
  priority: NotificationPriority,
): Promise<{ deliveredVia: NotificationChannel[]; ownerCheck: "ok" | "denied" | "not_found" }> {
  const row = await meta
    .selectFrom("notification_subscriptions")
    .select(["id", "user_id", "org_id", "channel", "config", "enabled"])
    .where("id", "=", bindingId)
    .executeTakeFirst();
  if (!row) return { deliveredVia: [], ownerCheck: "not_found" };
  if (row.user_id !== userId) return { deliveredVia: [], ownerCheck: "denied" };
  const driver = REGISTRY[row.channel];
  if (!driver) return { deliveredVia: [], ownerCheck: "ok" };
  let ok = false;
  try {
    ok = await driver.deliver({
      notificationId: "test-" + bindingId,
      orgId: row.org_id,
      userId,
      eventType: "test.notification",
      message: `Per-binding test at ${new Date().toISOString()} (priority=${priority}).`,
      link_url: "/me/notification-channels",
      priority,
      subscriptionConfig: row.config,
    });
  } catch (err) {
    console.error(`[notify:test-one] channel ${row.channel} threw:`, err);
  }
  return {
    deliveredVia: ok ? [row.channel] : [],
    ownerCheck: "ok",
  };
}

// ─────────── Account-level notifications (Communication Preferences) ─────────
// Platform notifications (feedback replies, announcements, Claude messages) are
// account-level, not workspace-scoped, so their channel choice lives in
// notification_account_prefs — NOT the per-(user,org) notification_subscriptions
// the per-workspace dispatch() above uses. notifyAccount() is deliberately
// self-contained (its own channel fan-out) so it can't regress the dispatch path.

/** Resolve a user's effective in_app/discord_dm/email enablement for one
 *  notification type, applying defaults for any channel with no explicit row. */
export async function resolveAccountPrefs(
  userId: string,
  notificationType: string,
): Promise<Record<PrefChannel, boolean>> {
  const rows = await meta
    .selectFrom("notification_account_prefs")
    .select(["channel", "enabled"])
    .where("user_id", "=", userId)
    .where("notification_type", "=", notificationType)
    .execute();
  const byChannel = new Map(rows.map((r) => [r.channel, r.enabled]));
  // Only asked when a default is actually needed, which is the first time a
  // user is notified about a type and never again once they have a row.
  let discordVerified: boolean | undefined;
  const verified = async (): Promise<boolean> => {
    if (discordVerified === undefined) {
      const conn = await meta
        .selectFrom("discord_connections")
        .select(["discord_user_id", "verified", "verified_app_id"])
        .where("user_id", "=", userId)
        .executeTakeFirst();
      // The same question the dispatcher asks, so a default cannot say "on"
      // for a channel delivery will refuse.
      discordVerified = discordConnectionState(conn) === "verified";
    }
    return discordVerified;
  };

  const out = {} as Record<PrefChannel, boolean>;
  for (const ch of ["in_app", "discord_dm", "email"] as PrefChannel[]) {
    const v = byChannel.get(ch);
    out[ch] =
      v === undefined
        ? defaultEnabled(ch, {
            discordVerified: ch === "discord_dm" ? await verified() : false,
            tier: tierOf(notificationType),
          })
        : v;
  }
  return out;
}

export interface NotifyAccountParams {
  idempotencyKey?: string;
  lateParts?: NoticePart[];
  origins?: NoticeOrigin[];
  observation?: NoticeObservation;
  userId: string;
  /** Only these channels, still each as the person set it. An AI-share offer
   *  is in the bell as an approval card with Approve and Deny (#6911); its
   *  email still goes, and a second bell row for the same offer would not. */
  only?: PrefChannel[];
  /** Org the in_app row is filed under (the user's filed-from / first workspace).
   *  Channel ENABLEMENT comes from account prefs, not this org's subscriptions. */
  representativeOrgId: string;
  /** A Tier-2 notification type key (see notification-catalog). */
  notificationType: string;
  message: string;
  /** Optional override for the Discord DM text only — when the DM wants a more
   *  formal/longer phrasing (e.g. a greeting) than the in-app bell. Falls back to
   *  `message` when unset. */
  discordMessage?: string;
  link_url?: string;
  module?: string;
  /** How loudly it arrives, as for a workspace notification. */
  priority?: NotificationPriority;
  /** The substance behind the sentence, rendered by the bell and as the
   *  Discord embed, as for a workspace notification.
   *
   *  No buttons: a press runs a workspace action as the person who pressed,
   *  inside the workspace that owns the notification, and an account notice
   *  (a sign-in, a feedback reply) belongs to no workspace. Its link is the
   *  way to act on it. */
  card?: NotificationCard;
  /** Optional richer email than the generic "<message> <link>" fallback.
   *  `replyTo` (optional) carries a tokenized reply-by-email address; `html`
   *  (optional) is a rich body sent alongside `text` (the plaintext fallback). */
  email?: { subject: string; text: string; html?: string; replyTo?: string; from?: string; inReplyTo?: string; references?: string; discordInvite?: boolean };
  /** Set when this notification ANSWERS something the user sent on a specific
   *  channel. An answer goes out on ONE channel (answerChannel): where the
   *  conversation is, unless the person turned that channel off, then the one
   *  they left on. The bell records it either way. Without this, a feedback
   *  reply emailed AND Discord-DM'd the same sentence to the same person
   *  (reported 2026-08-24). NEWS (a parcel arriving, a digest) has no origin
   *  and still fans out to every enabled channel. */
  originChannel?: "email" | "discord_dm" | "in_app";
}

/** The one outbound channel an ANSWER goes out on. The origin channel while
 *  the person has it on; otherwise the one they left on, Discord first (it is
 *  the one they have to have connected). Someone who chose Discord for
 *  feedback replies (email off) gets the DM and no email, whichever door the
 *  report came in by; somebody with every outbound channel off gets the bell
 *  only. Discord counts as on only when it can deliver (verified), so an
 *  answer is never sent into a connection that cannot take it while email
 *  would have. */
export function answerChannel(
  origin: "email" | "discord_dm" | "in_app",
  prefs: Record<PrefChannel, boolean>,
  discordReady: boolean,
): "email" | "discord_dm" | "in_app" {
  if (origin === "in_app") return "in_app";
  const on = { email: prefs.email, discord_dm: prefs.discord_dm && discordReady };
  if (on[origin]) return origin;
  if (on.discord_dm) return "discord_dm";
  if (on.email) return "email";
  return "in_app";
}

/** Deliver an account-level (platform) notification across the user's chosen
 *  channels: in_app (the bell), email (the platform sender), discord_dm (the
 *  bot — only if connected + verified). Honors the Communication Preferences
 *  matrix; a disabled channel is simply skipped. */
/** Whether an account notice may go out on a capped channel now (#7076): it
 *  takes the same per-person slot as a workspace dispatch, so the two funnels
 *  share one hourly budget. A credential (tier 1) is never held. Over the cap
 *  the notice waits for that channel's next summary and the bell says once
 *  that the channel paused. */
async function accountSendSlot(
  args: NotifyAccountParams,
  channel: "email" | "discord_dm",
  notificationId: string | null,
): Promise<"send" | "held" | "capped"> {
  if (tierOf(args.notificationType) === 1) return "send";
  const slot = await takeSendSlot(args.userId, channel);
  if (slot.allowed) return "send";
  if (slot.firstOver) await notePaused({ orgId: args.representativeOrgId, userId: args.userId, channel, slot });
  if (!notificationId) return "capped";
  await enqueueDeferred(meta as never, {
    user_id: args.userId,
    channel,
    notification_id: notificationId,
    org_id: args.representativeOrgId,
    event_type: args.notificationType,
    message: channel === "discord_dm" ? (args.discordMessage ?? args.message) : args.message,
    link_url: args.link_url ?? null,
    priority: args.priority ?? "normal",
    triggered_by: "activity",
  });
  return "held";
}

export async function notifyAccount(
  args: NotifyAccountParams,
): Promise<{ notificationId: string | null; deliveredVia: PrefChannel[]; outcomes: DeliveryOutcomes }> {
  if (args.observation?.kind === "late" && args.observation.urgency === "ordinary") {
    return { notificationId: await holdLateNotice("account", args), deliveredVia: [], outcomes: {} };
  }
  if (args.observation?.urgency === "safety") args = { ...args, priority: "urgent" };
  const resolved = await resolveAccountPrefs(args.userId, args.notificationType);
  const prefs = args.only
    ? (Object.fromEntries(Object.entries(resolved).map(([k, v]) => [k, v && args.only!.includes(k as PrefChannel)])) as typeof resolved)
    : resolved;
  const deliveredVia: PrefChannel[] = [];
  // Every channel says why, not just whether — a bare false cannot tell an
  // operator "they opted out" from "our sender is down". See delivery-outcome.ts.
  const outcomes: DeliveryOutcomes = {};
  let notificationId: string | null = null;

  // in_app — the row's existence IS the delivery (the bell reads the table).
  if (prefs.in_app || args.idempotencyKey || args.lateParts?.length) {
    const stored = await storeNotice(args.representativeOrgId, args.userId, args, (db, notice) => db
      .insertInto("notifications")
      .values({
        org_id: notice.representativeOrgId,
        user_id: notice.userId,
        event_type: notice.notificationType,
        dedupe_key: notice.idempotencyKey ?? null,
        ...(notice.origins?.length ? { origins: JSON.stringify(notice.origins) } : {}),
        module_name: notice.module ?? null,
        ...(currentChainId() ? { chain_id: currentChainId() } : {}),
        entity_type: null,
        entity_id: null,
        message: notice.message,
        link_url: notice.link_url ?? null,
        priority: notice.priority ?? "normal",
        delivered_via: prefs.in_app ? ["in_app"] : [],
        read_at: prefs.in_app ? null : new Date(),
        // jsonb-object-ok: one small document, written once, as dispatch does.
        card: notice.card ? (JSON.stringify(notice.card) as never) : null,
      }).onConflict((oc) => oc.columns(["org_id", "user_id", "dedupe_key"]).doNothing()).returning("id").executeTakeFirst());
    args = stored.notice;
    const inserted = stored.inserted;
    if (!inserted) return { notificationId: stored.existingId ?? null, deliveredVia: [], outcomes: {} };
    sometimesPrune(args.userId);
    announceNotificationChange(args.userId, { kind: "new", id: inserted.id });
    notificationId = inserted.id;
    if (prefs.in_app) deliveredVia.push("in_app");
    outcomes.in_app = prefs.in_app ? "sent" : "opted-out";
  } else {
    outcomes.in_app = "opted-out";
  }

  const conn =
    args.originChannel || prefs.discord_dm
      ? await meta
          .selectFrom("discord_connections")
          .select(["discord_user_id", "verified", "verified_app_id"])
          .where("user_id", "=", args.userId)
          .executeTakeFirst()
      : undefined;
  const answerOn = args.originChannel ? answerChannel(args.originChannel, prefs, discordConnectionState(conn) === "verified") : undefined;

  // email — only when the caller supplies an email payload (so an event that
  // isn't meant to email never does), gated by the user's pref + the PLATFORM
  // sender (managed mailer in prod), not per-user BYO SMTP.
  if (answerOn && answerOn !== "email") {
    outcomes.email = "ack-on-origin";
  } else if (!args.email) {
    outcomes.email = "not-offered";
  } else if (!prefs.email) {
    outcomes.email = "opted-out";
  } else if (!hasAuthEmailSender()) {
    outcomes.email = "no-sender";
  } else {
    const u = await meta
      .selectFrom("users")
      .select(["email"])
      .where("id", "=", args.userId)
      .executeTakeFirst();
    const slot = u?.email ? await accountSendSlot(args, "email", notificationId) : null;
    if (!u?.email) {
      outcomes.email = "no-address";
    } else if (slot !== "send") {
      outcomes.email = slot!;
    } else {
      const ok = await sendAuthEmail({ to: u.email, subject: args.email.subject, text: args.email.text, html: args.email.html, kind: "notification", replyTo: args.email.replyTo, from: args.email.from, inReplyTo: args.email.inReplyTo, references: args.email.references });
      if (ok) {
        deliveredVia.push("email");
        await logAccountEmail(args.userId, args.notificationType, args.email.discordInvite === true);
      }
      outcomes.email = ok ? "sent" : "send-failed";
    }
  }

  // discord_dm — only when the user has connected + verified Discord.
  if (answerOn && answerOn !== "discord_dm") {
    outcomes.discord_dm = "ack-on-origin";
  } else if (!prefs.discord_dm) {
    outcomes.discord_dm = "opted-out";
  } else {
    const state = discordConnectionState(conn);
    // Only a DM that would really go takes a send slot.
    const dmSlot = state === "verified" ? await accountSendSlot(args, "discord_dm", notificationId) : null;
    if (state === "not-connected") {
      outcomes.discord_dm = "not-connected";
    } else if (state === "unverified") {
      outcomes.discord_dm = "unverified";
    } else if (state === "stale-app") {
      // Verified, but by a Discord app that is no longer the one sending. The
      // current bot may not share a server with this person, so the DM would
      // vanish rather than fail loudly. Say so instead of sending into it.
      outcomes.discord_dm = "stale-app";
    } else if (dmSlot !== "send") {
      outcomes.discord_dm = dmSlot!;
    } else if (!args.originChannel && (await phoneTookAccountNotice(args, notificationId))) {
      outcomes.discord_dm = "on-phone";
    } else {
      // The same DM a workspace notification becomes, card and all.
      const res = await sendDiscordDm({
        discord_user_id: conn!.discord_user_id!,
        ...discordDmPayload({
          notificationId: notificationId ?? "",
          message: args.discordMessage ?? args.message,
          link_url: args.link_url ?? null,
          card: args.card ?? null,
          actions: null,
        }),
      });
      if (res.ok) deliveredVia.push("discord_dm");
      outcomes.discord_dm = dmOutcome(res);
      if (dmResultUnverifies(res)) {
        // BLOCKED is durable, not a blip: privacy settings, a bot that shares no
        // server, a deleted account. Leaving `verified` true means every future
        // notification goes quietly nowhere and the settings page keeps claiming
        // Discord works. Dropping it surfaces the reconnect prompt and lets the
        // account-pref fallback route this person somewhere they will see it.
        //
        // A transient failure (bot not configured, non-2xx, timeout) is left
        // alone — dmResultUnverifies is false for those, so a bot restart during
        // a notification wave no longer unverifies everyone at once (audit B4a).
        await meta
          .updateTable("discord_connections")
          .set({ verified: false, updated_at: new Date() })
          .where("user_id", "=", args.userId)
          .execute();
      }
    }
  }

  return { notificationId, deliveredVia, outcomes };
}

/** An account notice goes to a registered phone in the Discord message's place, as a workspace one does. An answer
 *  stays where the conversation is; quiet hours leave it to Discord, which has its own. */
async function phoneTookAccountNotice(args: NotifyAccountParams, notificationId: string | null): Promise<boolean> {
  try {
    if ((await pushDevicesFor(args.userId, args.representativeOrgId)).length === 0) return false;
    const settings = await pushSettingsFor(args.userId);
    const priority = args.priority ?? "normal";
    if (settings.discord_too || (settings.chosen && !worthAPush(priority, settings)) || heldForQuietHours(priority, settings, new Date())) return false;
    if ((await channelsOffFor(args.userId)).has("browser_push")) return false;
    return await browserPushChannel.deliver({
      notificationId: notificationId ?? `account-${args.notificationType}`,
      orgId: args.representativeOrgId,
      userId: args.userId,
      eventType: args.notificationType,
      message: args.message,
      link_url: args.link_url ?? null,
      priority,
      subscriptionConfig: null,
      payload: null,
      actions: null,
    });
  } catch (err) {
    console.warn("[notify-account] push failed, sending to Discord:", (err as Error).message);
    return false;
  }
}

/** One row per account email sent (account_email_sends): the weekly count of
 *  feedback emails and each person's Discord-invitation showings both read it.
 *  A failed write is logged and never undoes a send that already happened. */
async function logAccountEmail(userId: string, notificationType: string, discordInvite: boolean): Promise<void> {
  try {
    await meta.insertInto("account_email_sends").values({ user_id: userId, notification_type: notificationType, discord_invite: discordInvite }).execute();
  } catch (err) {
    console.warn("[notify-account] could not record an email send:", (err as Error).message);
  }
}

export interface NotificationListItem {
  id: string;
  event_type: string;
  module_name: string | null;
  message: string;
  link_url: string | null;
  /** The substance behind the one-liner, when there is any — same card the
   *  Discord DM renders as an embed, so the bell is not the one surface left
   *  saying "something happened" without saying what. */
  card: NotificationCard | null;
  /** The stored file this is about; the app builds its thumbnail address. */
  picture: { file_id: string; alt?: string } | null;
  read_at: Date | null;
  created_at: Date;
  /** When the thing the buttons decide has been decided: how, and when. Its
   *  buttons are gone (notification-subjects.ts). */
  settled: Settled | null;
  /** What set it off: "Why?" opens that chain (#10067). */
  chain_id: string | null;
}

export async function listForUser(
  userId: string,
  orgId: string,
  opts: { limit?: number; unreadOnly?: boolean; before?: string } = {},
): Promise<NotificationListItem[]> {
  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
  let q = meta
    .selectFrom("notifications")
    .select([
      "id",
      "event_type",
      "module_name",
      "message",
      "link_url",
      "card",
      "picture",
      // The pressable things. Not selected here for a long time, which is why
      // the app could not render a button Discord already showed.
      "actions",
      "read_at",
      "created_at",
      "chain_id",
      "org_id",
      "entity_type",
      "entity_id",
      "access_subjects",
    ])
    .where("user_id", "=", userId)
    .where("org_id", "=", orgId)
    // Ordered on the millisecond, the precision the page cursor can carry
    // across JSON: comparing microsecond rows against a millisecond cursor
    // skips the rows that fall between the two.
    .orderBy(sql`date_trunc('milliseconds', created_at)`, "desc")
    .orderBy("id", "desc")
    .limit(limit);
  if (opts.unreadOnly) q = q.where("read_at", "is", null);
  // `<created_at ISO>|<id>`: strictly after the last row of the previous page
  // in that order, the id breaking a tie between rows of the same millisecond.
  const c = decodeKeysetCursor(opts.before);
  if (c?.id && /^[0-9a-f-]{36}$/i.test(c.id)) {
    q = q.where(sql<boolean>`(date_trunc('milliseconds', created_at), id) < (${c.at}, ${c.id}::uuid)`);
  }
  const projected = q.select(sql<boolean>`(select record_access_on from orgs where orgs.id = notifications.org_id)`.as("record_access_on"));
  const rows = await readVisibleNoticePage(userId, limit, () => projected.execute(), (last) => projected
    .where(sql<boolean>`(date_trunc('milliseconds', created_at), id) < (${last.created_at}, ${last.id}::uuid)`).execute());
  return (await settleForDisplay(rows)).map(({ org_id: _o, entity_type: _t, entity_id: _i, ...rest }) => rest);
}

export async function markRead(notificationId: string, userId: string): Promise<void> {
  await meta
    .updateTable("notifications")
    .set({ read_at: new Date() })
    .where("id", "=", notificationId)
    .where("user_id", "=", userId)
    .execute();
  announceNotificationChange(userId, { kind: "changed", id: notificationId });
}

export async function markAllRead(userId: string, orgId: string): Promise<number> {
  const updated = await meta
    .updateTable("notifications")
    .set({ read_at: new Date() })
    .where("user_id", "=", userId)
    .where("org_id", "=", orgId)
    .where("read_at", "is", null)
    .returning("id")
    .execute();
  return updated.length;
}

export async function unreadCount(userId: string, orgId: string): Promise<number> {
  const row = await meta
    .selectFrom("notifications")
    .select(({ fn }) => fn.countAll<string>().as("c"))
    .select(sql<NoticeRef[]>`coalesce(jsonb_agg(jsonb_build_object('id', id, 'org_id', org_id, 'entity_id', entity_id, 'access_subjects', access_subjects))
      filter (where exists (select 1 from orgs where orgs.id = notifications.org_id and orgs.record_access_on)), '[]'::jsonb)`.as("protected_refs"))
    .where("user_id", "=", userId)
    .where("org_id", "=", orgId)
    .where("read_at", "is", null)
    .executeTakeFirstOrThrow();
  return visibleNoticeCount(userId, Number(row.c), row.protected_refs ?? []);
}

// ─────── Cross-workspace variants for /me/notifications ─────────────
// The header bell wants "everything for this user, no matter which
// workspace they're currently viewing". These variants join through
// org_memberships so we only return notifications for orgs the user
// still belongs to (handles the "you were removed from a workspace"
// case implicitly).

export interface CrossOrgNotificationListItem extends NotificationListItem {
  org_id: string;
  org_name: string;
  org_slug: string;
}

export async function listForUserAcrossOrgs(
  userId: string,
  opts: { limit?: number; unreadOnly?: boolean; before?: string; orgSlug?: string } = {},
): Promise<CrossOrgNotificationListItem[]> {
  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
  let q = meta
    .selectFrom("notifications as n")
    .innerJoin("org_memberships as m", (j) =>
      j.onRef("m.org_id", "=", "n.org_id").on("m.user_id", "=", userId),
    )
    .innerJoin("orgs as o", "o.id", "n.org_id")
    .select([
      "n.id as id",
      "n.event_type as event_type",
      "n.module_name as module_name",
      "n.message as message",
      "n.link_url as link_url",
      "n.card as card",
      "n.picture as picture",
      "n.actions as actions",
      "n.read_at as read_at",
      "n.created_at as created_at",
      "n.chain_id as chain_id",
      "n.org_id as org_id",
      "o.name as org_name",
      "o.slug as org_slug",
      "n.entity_type as entity_type",
      "n.entity_id as entity_id",
      "n.access_subjects as access_subjects",
    ])
    .where("n.user_id", "=", userId)
    // The same order and cursor as one workspace's list (listForUser): on the
    // millisecond, the id breaking a tie, so a page that ends inside a
    // millisecond neither repeats nor skips a row.
    .orderBy(sql`date_trunc('milliseconds', n.created_at)`, "desc")
    .orderBy("n.id", "desc")
    .limit(limit);
  if (opts.unreadOnly) q = q.where("n.read_at", "is", null);
  if (opts.orgSlug) q = q.where("o.slug", "=", opts.orgSlug);
  const c = decodeKeysetCursor(opts.before);
  if (c?.id && /^[0-9a-f-]{36}$/i.test(c.id)) {
    q = q.where(sql<boolean>`(date_trunc('milliseconds', n.created_at), n.id) < (${c.at}, ${c.id}::uuid)`);
  }
  const projected = q.select("o.record_access_on");
  const rows = await readVisibleNoticePage(userId, limit, () => projected.execute(), (last) => projected
    .where(sql<boolean>`(date_trunc('milliseconds', n.created_at), n.id) < (${last.created_at}, ${last.id}::uuid)`).execute());
  return (await settleForDisplay(rows)).map(({ entity_type: _t, entity_id: _i, ...rest }) => rest);
}

export async function unreadCountAcrossOrgs(userId: string): Promise<number> {
  const row = await meta
    .selectFrom("notifications as n")
    .innerJoin("org_memberships as m", (j) =>
      j.onRef("m.org_id", "=", "n.org_id").on("m.user_id", "=", userId),
    )
    .select(({ fn }) => fn.countAll<string>().as("c"))
    .select(sql<NoticeRef[]>`coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'org_id', n.org_id, 'entity_id', n.entity_id, 'access_subjects', n.access_subjects))
      filter (where exists (select 1 from orgs where orgs.id = n.org_id and orgs.record_access_on)), '[]'::jsonb)`.as("protected_refs"))
    .where("n.user_id", "=", userId)
    .where("n.read_at", "is", null)
    .executeTakeFirstOrThrow();
  return visibleNoticeCount(userId, Number(row.c), row.protected_refs ?? []);
}

/** Back to unread: "I read it and I still have to do it". */
export async function markUnread(notificationId: string, userId: string): Promise<void> {
  await meta
    .updateTable("notifications")
    .set({ read_at: null })
    .where("id", "=", notificationId)
    .where("user_id", "=", userId)
    .execute();
  announceNotificationChange(userId, { kind: "changed", id: notificationId });
}

/** Delete one of a person's own notifications. A digest still waiting to
 *  carry it drops it too (the deferred row cascades). */
export async function remove(notificationId: string, userId: string): Promise<boolean> {
  const gone = await meta.deleteFrom("notifications").where("id", "=", notificationId).where("user_id", "=", userId).returning("id").execute();
  if (gone.length) announceNotificationChange(userId, { kind: "changed", id: notificationId });
  return gone.length > 0;
}

/** Delete every notification a person has read, in every workspace. */
export async function removeRead(userId: string): Promise<number> {
  const gone = await meta.deleteFrom("notifications").where("user_id", "=", userId).where("read_at", "is not", null).returning("id").execute();
  if (gone.length) announceNotificationChange(userId, { kind: "changed" });
  return gone.length;
}

/** How long a notification somebody has READ is kept. An unread one is kept
 *  until it is read or deleted: pruning what nobody has seen would lose it
 *  unread. Before this nothing pruned either, and the table only grew. */
export const READ_RETENTION_DAYS = 180;

/** Drop one person's read notifications past READ_RETENTION_DAYS. Cheap (their
 *  own rows), run now and then as their notifications arrive, never awaited
 *  by the dispatch that triggered it. */
export async function pruneRead(userId: string): Promise<number> {
  const gone = await meta
    .deleteFrom("notifications")
    .where("user_id", "=", userId)
    .where("read_at", "<", sql<Date>`now() - make_interval(days => ${READ_RETENTION_DAYS})`)
    .returning("id")
    .execute();
  return gone.length;
}

function sometimesPrune(userId: string): void {
  if (Math.random() >= 0.05) return;
  // Calendar claims are read for a day, an event's own key for as long as anything may still retry it.
  void sql`delete from notification_subject_claims where claimed_at < now() - case when day = 'event' then interval '90 days' else interval '7 days' end`
    .execute(meta)
    .catch((err) => console.error("[notifications] claim prune failed:", (err as Error).message));
  void pruneRead(userId).catch((err) => console.error("[notifications] retention prune failed:", (err as Error).message));
}

export async function markAllReadAcrossOrgs(userId: string): Promise<number> {
  const updated = await meta
    .updateTable("notifications")
    .set({ read_at: new Date() })
    .where("user_id", "=", userId)
    .where("read_at", "is", null)
    .returning("id")
    .execute();
  if (updated.length) announceNotificationChange(userId, { kind: "changed" });
  return updated.length;
}

/**
 * Tell the deployment's OPERATORS that something happened, rather than telling a
 * tenant. `dispatch` is org+user scoped, which is right for "your print finished"
 * and useless for "a stranger just signed up": the new account's own org is the one
 * place nobody wants that notice.
 *
 * So this fans the event out to every address in SUPERADMIN_EMAILS, dispatching under
 * each admin's own first org, exactly as the invite-accepted path already does for the
 * inviter. Each admin then routes it wherever they like through the ordinary
 * notification-channel settings, Discord included, with no special-cased webhook.
 *
 * Failure here must never break the thing being reported, so every admin is attempted
 * independently and errors are logged rather than thrown.
 */
export async function notifyPlatformAdmins(p: {
  eventType: string;
  message: string;
  /** Where the operator acts on it: an admin console page ("/admin/users"). */
  link_url: string;
  priority?: NotificationPriority;
  payload?: unknown;
}): Promise<number> {
  const emails = (env.SUPERADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (emails.length === 0) return 0;

  let delivered = 0;
  for (const email of emails) {
    try {
      const admin = await meta
        .selectFrom("users")
        .select("id")
        .where(sql`lower(email)`, "=", email)
        .executeTakeFirst();
      if (!admin) continue; // configured but never signed in yet

      // Their first org, same rule the invite path uses to pick a home for the notice.
      const org = await meta
        .selectFrom("org_memberships")
        .select("org_id")
        .where("user_id", "=", admin.id)
        .orderBy("joined_at", "asc")
        .executeTakeFirst();
      if (!org) continue;

      await dispatch({
        orgId: org.org_id,
        userId: admin.id,
        eventType: p.eventType,
        message: p.message,
        link_url: p.link_url,
        priority: p.priority ?? "normal",
        payload: p.payload,
      });
      delivered++;
    } catch (err) {
      console.error(`[notify-admins] ${p.eventType} to ${email} failed:`, err);
    }
  }
  return delivered;
}

interface NoticeRef { id: string; org_id: string; entity_id: string | null; access_subjects?: string[] }

async function visibleNotices<T extends NoticeRef & { record_access_on?: boolean }>(userId: string, rows: T[]): Promise<Array<Omit<T, "record_access_on" | "access_subjects">>> {
  const hidden = new Map<string, ReadonlySet<string>>();
  for (const row of rows) if (row.record_access_on && !hidden.has(row.org_id)) hidden.set(row.org_id, await hiddenForUser(row.org_id, userId, rows.filter((ref) => ref.org_id === row.org_id).flatMap((ref) => [ref.id, ...(ref.entity_id ? [ref.entity_id] : []), ...(ref.access_subjects ?? [])])));
  return rows.filter((row) => !hidden.get(row.org_id)?.has(row.id) && !(row.entity_id && hidden.get(row.org_id)?.has(row.entity_id)) && !(row.access_subjects ?? []).some((id) => hidden.get(row.org_id)?.has(id)))
    .map(({ record_access_on: _on, access_subjects: _subjects, ...row }) => row);
}

async function visibleNoticeCount(userId: string, total: number, refs: NoticeRef[]): Promise<number> {
  const visible = await visibleNotices(userId, refs.map((ref) => ({ ...ref, record_access_on: true })));
  return total - refs.length + visible.length;
}

async function readVisibleNoticePage<T extends NoticeRef & { record_access_on?: boolean; created_at: Date | string }>(
  userId: string, limit: number, first: () => Promise<T[]>, after: (last: T) => Promise<T[]>,
): Promise<Array<Omit<T, "record_access_on" | "access_subjects">>> {
  const visible: Array<Omit<T, "record_access_on" | "access_subjects">> = [];
  let rows = await first();
  while (rows.length) {
    visible.push(...await visibleNotices(userId, rows));
    if (visible.length >= limit || rows.length < limit) break;
    rows = await after(rows[rows.length - 1]!);
  }
  return visible.slice(0, limit);
}
