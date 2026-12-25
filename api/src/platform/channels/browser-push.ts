// Browser push (#5267): Web Push to each device a person turned notifications
// on for, the iPhone and iPad Home Screen app included. A device is found by
// the person, never by a subscription's config: the delivery sweeper flushes
// a held push with no config at all.
//
// What a push carries is decided in push-policy.ts (a title, one line, the
// link, the badge; never a card or a private notification's words); how it is
// sent, retried and written down is push-delivery.ts.
import { meta } from "../../db/meta.js";
import { buildPushPayload } from "../push-policy.js";
import { pushDevicesFor, pushToDevices, unreadCountFor, type PushDevice } from "../push-delivery.js";
import { canDeliverDiscordDm } from "../discord-connection.js";
import type { Channel, ChannelEvent } from "./types.js";
import { productName } from "../product-name.js";

async function workspaceName(orgId: string): Promise<string> {
  if (!orgId) return productName();
  const row = await meta.selectFrom("orgs").select("name").where("id", "=", orgId).executeTakeFirst();
  return row?.name ?? productName();
}

/** A person moved to the phone-first default by an update is told once, with their first push, where to change it. */
async function tellPhoneFirstOnce(userId: string, devices: PushDevice[]): Promise<void> {
  const owed = await meta.updateTable("push_settings").set({ phone_first_note_owed: false }).where("user_id", "=", userId).where("phone_first_note_owed", "=", true).returning("user_id").executeTakeFirst();
  if (!owed) return;
  const conn = await meta.selectFrom("discord_connections").select(["discord_user_id", "verified", "verified_app_id"]).where("user_id", "=", userId).executeTakeFirst();
  if (!canDeliverDiscordDm(conn)) return;
  const note = buildPushPayload({
    notificationId: "phone-first",
    eventType: "platform.push.phone_first",
    message: "This phone now gets what Discord messages did, and those are not repeated on Discord. Tap to change that.",
    // PAGE-LINK: it is about the person's own delivery settings, which this page holds
    link_url: "/me/communication",
    priority: "normal",
    title: productName(),
    unread: null,
  });
  await pushToDevices(devices, note, "normal");
}

export const browserPushChannel: Channel = {
  name: "browser_push",
  async deliver(event: ChannelEvent): Promise<boolean> {
    const devices = await pushDevicesFor(event.userId, event.orgId || null);
    if (devices.length === 0) return false;
    const digestCount = (event.payload as { digest_count?: number } | null | undefined)?.digest_count;
    const payload = buildPushPayload({
      notificationId: event.notificationId,
      eventType: event.eventType,
      message: event.message,
      link_url: event.link_url,
      priority: event.priority,
      private: event.private === true,
      title: await workspaceName(event.orgId),
      unread: await unreadCountFor(event.userId),
      digestCount,
      asks: !!event.actions?.length,
    });
    const outcomes = await pushToDevices(devices, payload, event.priority);
    const sent = outcomes.some((o) => o.outcome === "sent");
    if (sent) await tellPhoneFirstOnce(event.userId, devices).catch((err) => console.warn("[push] phone-first note:", (err as Error).message));
    return sent;
  },
};
