// Discord channel — POSTs to a server-side incoming webhook URL.
//
// Plain notifications render as a `content` message (≤2000 chars) + an embed
// with the "Open in Cobblr" link. A module can send a RICHER post by attaching
// `payload.embed` (title / color / fields) and `payload.links` (extra links) —
// and `payload.embed.image_url`, which we grab a single frame from (a webcam
// snapshot) and upload alongside the embed. This is what digifab's print updates
// use to beat the OctoEverywhere/OctoPrint-Discord-plugin experience: progress +
// ETA + a live snapshot + a "Live view" link, in one post.
//
// No auth keys — the webhook URL itself is the secret. Per-user config lives in
// notification_subscriptions.config: { webhook_url: "https://discord.com/api/webhooks/<id>/<token>" }.

import { sql } from "kysely";
import { meta } from "../../db/meta.js";
import { rememberDiscordCopy } from "../discord-card-copies.js";
import { escapeDiscord } from "@cobblr/platform-contract/discord-text";
import { cardAccent } from "./discord-card.js";
import { productName } from "../product-name.js";
import { notifyFetch, postJson } from "./http-helpers.js";
import { grabJpegFrame } from "./image-grab.js";
import { readPictureForSend } from "../notification-picture.js";
import type { Channel, ChannelEvent } from "./types.js";

interface DiscordConfig {
  webhook_url?: string;
}
interface DiscordEmbedSpec {
  title?: string;
  color?: number;
  fields?: Array<{ name?: string; value?: string; inline?: boolean }>;
  image_url?: string;
}
interface DiscordPayload {
  links?: Array<{ label?: string; url?: string }>;
  embed?: DiscordEmbedSpec;
}

const WEBHOOK_PREFIX = "https://discord.com/api/webhooks/";

function readConfig(payload: unknown): DiscordConfig | null {
  if (!payload || typeof payload !== "object") return null;
  const cfg = payload as DiscordConfig;
  if (typeof cfg.webhook_url !== "string" || !cfg.webhook_url.startsWith(WEBHOOK_PREFIX)) return null;
  return cfg;
}

function linkLine(event: ChannelEvent, extra?: DiscordPayload["links"]): string | null {
  const links: string[] = [];
  if (event.link_url) links.push(`[Open in ${productName()}](${event.link_url})`);
  if (Array.isArray(extra)) {
    for (const l of extra) {
      if (l && typeof l.url === "string" && /^https?:\/\//.test(l.url)) links.push(`[${escapeDiscord((l.label ?? "Link").slice(0, 40))}](${l.url})`);
    }
  }
  return links.length ? links.join(" · ") : null;
}

export const discordChannel: Channel = {
  name: "discord",
  async deliver(event: ChannelEvent): Promise<boolean> {
    const cfg = readConfig(event.subscriptionConfig);
    if (!cfg?.webhook_url) {
      console.warn(`[notify:discord] subscription has no webhook_url; skipping`);
      return false;
    }
    const tracked = !!event.actions?.length;
    const url = new URL(cfg.webhook_url);
    if (tracked) url.searchParams.set("wait", "true");
    const destination = url.href;
    const record = async (res: Response): Promise<void> => {
      if (!tracked) return;
      const message = await res.json() as { id: string; channel_id: string };
      const sub = await meta.selectFrom("notification_subscriptions").select("id")
        .where("org_id", "=", event.orgId).where("user_id", "=", event.userId).where("channel", "=", "discord")
        .where(sql<boolean>`config->>'webhook_url' = ${cfg.webhook_url}`).executeTakeFirst();
      if (sub) await rememberDiscordCopy(event.notificationId, message, sub.id, url.pathname.split("/")[3]);
    };
    const p = (event.payload ?? {}) as DiscordPayload;
    // Read as markdown by Discord: escaped, so a file name shows as written.
    const content = escapeDiscord(event.message).slice(0, 2000);
    const desc = linkLine(event, p.links);

    // Rich embed (digifab print updates) — title, color, fields, + a snapshot.
    if (p.embed) {
      const embed: Record<string, unknown> = {};
      if (p.embed.title) embed.title = p.embed.title.slice(0, 256);
      if (typeof p.embed.color === "number") embed.color = p.embed.color;
      if (desc) embed.description = desc;
      if (Array.isArray(p.embed.fields)) {
        embed.fields = p.embed.fields
          .filter((f) => f?.name && f?.value)
          .slice(0, 10)
          .map((f) => ({ name: String(f.name).slice(0, 256), value: escapeDiscord(String(f.value)).slice(0, 1024), inline: f.inline ?? true }));
      }
      // Try to attach a live snapshot grabbed from the camera URL.
      const frame = p.embed.image_url ? await grabJpegFrame(event.orgId, p.embed.image_url) : null;
      if (frame) {
        embed.image = { url: "attachment://snapshot.jpg" };
        return postMultipart(event.orgId, destination, { content, embeds: [embed] }, { name: "snapshot.jpg", type: "image/jpeg", bytes: frame }, record);
      }
      return postJson({ orgId: event.orgId, url: destination, onResponse: record, body: { content, embeds: [embed] }, channelName: "discord" });
    }

    // The record's picture goes up as the post's own file, never as a link to
    // our copy; without one (or if it cannot be read) the post is as before.
    const picture = event.picture ? await readPictureForSend(event.orgId, event.picture.fileId, event.picture.alt).catch(() => null) : null;
    const upload = picture ? { name: picture.filename, type: picture.mimeType, bytes: picture.bytes } : null;
    const withImage = (embed: Record<string, unknown>): Record<string, unknown> => (upload ? { ...embed, image: { url: `attachment://${upload.name}` } } : embed);

    // A notification with a CARD: the same embed the DM channel draws
    // (heading, body, footer, the link behind the title). Buttons are not
    // possible here - Discord refuses components on a webhook post - so the
    // link is what the card offers, and the card is still the card rather
    // than three lines of text.
    if (event.card) {
      const embed: Record<string, unknown> = { color: cardAccent(event.card) };
      if (event.card.heading) embed.title = event.card.heading.slice(0, 250);
      if (event.card.body) embed.description = escapeDiscord(event.card.body).slice(0, 4000);
      if (event.card.context) embed.footer = { text: event.card.context.slice(0, 2000) };
      if (event.link_url) embed.url = event.link_url;
      const body = { content: desc ?? "", embeds: [withImage(embed)] };
      return upload ? postMultipart(event.orgId, destination, body, upload, record) : postJson({ orgId: event.orgId, url: destination, onResponse: record, body, channelName: "discord" });
    }

    // Plain notification — content + a link embed (the original behaviour).
    const body: Record<string, unknown> = { content };
    if (desc || upload) body.embeds = [withImage(desc ? { description: desc } : {})];
    if (upload) return postMultipart(event.orgId, destination, body, upload, record);
    return postJson({ orgId: event.orgId, url: destination, onResponse: record, body, channelName: "discord" });
  },
};

/** POST a Discord webhook as multipart so we can attach the image (a camera snapshot, a record's picture). */
async function postMultipart(orgId: string, url: string, payloadJson: unknown, file: { name: string; type: string; bytes: Uint8Array }, onResponse: (res: Response) => Promise<void>): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(payloadJson));
    form.append("files[0]", new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
    const res = await notifyFetch(orgId, url, { method: "POST", body: form, signal: controller.signal });
    if (!res.ok) {
      console.warn(`[notify:discord] ${url} → ${res.status} (multipart)`);
      return false;
    }
    await onResponse(res);
    return true;
  } catch (err) {
    console.warn(`[notify:discord] ${url} → ${(err as Error).message} (multipart)`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
