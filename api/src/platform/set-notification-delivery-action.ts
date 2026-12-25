// Where one kind of notification goes, set by the person or an assistant acting for them (#10065): phone,
// Discord, both, or the bell alone. Always the caller's own choices, never another person's; Undo puts the
// earlier choice back.
import type { ActionInvokeContext } from "@cobblr/platform-contract";
import { registerHandler, registerUndo } from "./actions.js";
import { randomUUID } from "node:crypto";
import { meta } from "../db/meta.js";
import { browserPushChannel } from "./channels/browser-push.js";
import { discordDmChannel } from "./channels/discord-dm.js";
import { enqueueDeferred } from "./delivery-windows.js";
import { canDeliverDiscordDm } from "./discord-connection.js";
import { kindChoiceFor } from "./notification-kind-choice.js";
import { pushDevicesFor, pushSettingsFor } from "./push-delivery.js";
import { channelsOffFor } from "./push-handoff.js";
import { heldForQuietHours } from "./push-policy.js";
import { choiceSentence, isKnownKindPattern, setKindChoice, type KindChannel } from "./notification-kind-channels.js";

export const DELIVERY_TO = ["phone", "discord", "both", "bell", "default"] as const;
export type DeliveryTo = (typeof DELIVERY_TO)[number];

const CHANNELS: Record<DeliveryTo, KindChannel[] | null> = {
  phone: ["browser_push"],
  discord: ["discord_dm"],
  both: ["browser_push", "discord_dm"],
  bell: [],
  default: null,
};

/** The word for a stored choice, so Undo asks for exactly what was there. */
export function deliveryWord(channels: readonly KindChannel[] | null): DeliveryTo {
  if (channels === null) return "default";
  const phone = channels.includes("browser_push");
  const discord = channels.includes("discord_dm");
  return phone && discord ? "both" : phone ? "phone" : discord ? "discord" : "bell";
}

/** Which of a person's own channels a kind reaches with this choice (null: their defaults). */
async function reaches(userId: string, choice: readonly string[] | null): Promise<Set<KindChannel>> {
  const off = await channelsOffFor(userId);
  const conn = await meta.selectFrom("discord_connections").select(["discord_user_id", "verified", "verified_app_id"]).where("user_id", "=", userId).executeTakeFirst();
  const phone = !off.has("browser_push") && (await pushDevicesFor(userId)).length > 0;
  const discord = !off.has("discord_dm") && canDeliverDiscordDm(conn);
  const out = new Set<KindChannel>();
  if (phone && (!choice || choice.includes("browser_push"))) out.add("browser_push");
  if (discord && (choice ? choice.includes("discord_dm") : !phone || (await pushSettingsFor(userId)).discord_too === true)) out.add("discord_dm");
  return out;
}

/** A short note on each channel the kind no longer reaches, so nobody is cut off from their questions unseen.
 *  A phone in quiet hours is not woken: it gets the note when they end. */
async function tellWhereItWas(userId: string, orgId: string, kind: string, was: Set<KindChannel>, is: Set<KindChannel>): Promise<void> {
  for (const channel of was) {
    if (is.has(channel)) continue;
    const note = {
      notificationId: randomUUID(), orgId, userId, eventType: "platform.notifications.moved",
      message: `An assistant or token changed where ${kind} notifications reach you: they no longer come here. Change it under Notifications.`,
      // PAGE-LINK: the setting is on that page; there is no record to open.
      link_url: "/me/communication", priority: "normal" as const, subscriptionConfig: null, actions: null,
    };
    try {
      if (channel === "browser_push" && heldForQuietHours("normal", await pushSettingsFor(userId), new Date())) {
        await enqueueDeferred(meta as never, { user_id: userId, channel, notification_id: note.notificationId, org_id: orgId, event_type: note.eventType, message: note.message, link_url: note.link_url, priority: "normal", triggered_by: "activity" });
      } else await (channel === "browser_push" ? browserPushChannel : discordDmChannel).deliver(note);
    } catch (err) {
      console.warn("[notify] the note about a moved kind did not go:", (err as Error).message);
    }
  }
}

export function registerNotificationDeliveryAction(): void {
  registerHandler("platform.set-notification-delivery", async (ctx: ActionInvokeContext) => {
    const args = (ctx.args ?? {}) as { kind?: unknown; to?: unknown };
    const kind = String(args.kind ?? "").trim();
    const to = String(args.to ?? "").trim().toLowerCase() as DeliveryTo;
    if (!ctx.userId) return { ok: false, error: "Notification choices are a person's own; this ran as nobody." };
    if (!isKnownKindPattern(kind)) return { ok: false, error: `${kind || "That"} is not a kind of notification here. Read your notification delivery for the kinds.` };
    if (!DELIVERY_TO.includes(to)) return { ok: false, error: `Say where it goes: ${DELIVERY_TO.join(", ")}.` };
    const channels = CHANNELS[to];
    const could = await reaches(ctx.userId, await kindChoiceFor(ctx.userId, kind));
    const before = await setKindChoice(ctx.userId, kind, channels);
    // Not pressed on the person's own page (an assistant, a token): say so where it used to reach them.
    if (!ctx.fromPage) await tellWhereItWas(ctx.userId, ctx.orgId, kind, could, await reaches(ctx.userId, await kindChoiceFor(ctx.userId, kind)));
    const summary = channels ? `${choiceSentence(kind, channels)}.` : "Back to the defaults for that kind.";
    return { ok: true, summary, data: { kind, before: deliveryWord(before) } };
  });
  // UNDO: the choice is the person's own row for one kind; the step puts that row back through this same action
  registerUndo("platform.set-notification-delivery", (result) => {
    const data = (result as { data?: { kind?: unknown; before?: unknown } } | null)?.data;
    if (typeof data?.kind !== "string" || typeof data.before !== "string") return null;
    return { action_id: "platform:set-notification-delivery", args: { kind: data.kind, to: data.before } };
  });
}
