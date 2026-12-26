// A print-update destination that is a CHANNEL TEMPLATE (#9912): instead of one
// fixed Discord channel, one channel per printer inside a category of a linked
// Discord server, named from a pattern. The server and its channels are
// core-integrations'; this file only says which printer needs which channel and
// asks for it through the platform seam (DISCORD_SERVER_CONNECTOR), never by
// importing core-integrations.
//
// A printer that joins the farm gets its channel; a printer that is renamed has
// its channel renamed; a printer that is removed has its channel archived (never
// deleted); and the first update finds its channel even if none of that ran.
//
// Subjects are printers today. The subject is one function (printerSubject), so
// the tag and family scopes (#9911) add theirs beside it.

import { platform } from "@cobblr/platform-contract";
import {
  DISCORD_SERVER_ACTIONS,
  DISCORD_SERVER_CONNECTOR,
  type ArchiveSubjectChannelArgs,
  type DiscordChannelFailure,
  type DiscordSubject,
  type EnsureSubjectChannelsArgs,
  type EnsureSubjectChannelsResult,
  type PostToChannelArgs,
  type RenameSubjectChannelArgs,
  type SimpleChannelResult,
} from "@cobblr/platform-contract/discord-server-channels";
import { scopeMatches } from "./print-rule-scope.js";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";

export const TEMPLATE_KIND = "discord_template";

/** What a Discord-server destination holds (encrypted, like every destination):
 *  `printer` is the channel template, one channel per printer in a category;
 *  `channel` is one existing channel (made by hand or by Cobblr) every update goes to. */
export interface TemplateDestination {
  server_id: string;
  category_id: string;
  pattern: string;
  /** Names this destination's channels, so a channel is found again by it. */
  owner_key: string;
  per: "printer" | "channel";
  /** For `channel`: Cobblr's id for the channel. */
  channel_id?: string;
}

export const ownerKeyFor = (channelId: string) => `digifab:print-updates:${channelId}`;

export function asTemplate(creds: Record<string, unknown>): TemplateDestination | null {
  const t = creds as Partial<TemplateDestination>;
  if (!t.server_id || !t.owner_key) return null;
  if (t.per === "channel") return t.channel_id ? { server_id: String(t.server_id), category_id: "", pattern: "", owner_key: String(t.owner_key), per: "channel", channel_id: String(t.channel_id) } : null;
  if (!t.category_id) return null;
  return { server_id: String(t.server_id), category_id: String(t.category_id), pattern: String(t.pattern || "{{printer}}"), owner_key: String(t.owner_key), per: "printer" };
}

/** The printer a channel follows: its stable key and the name it is shown by. */
export const printerSubject = (connectionId: string, serial: string, name: string): DiscordSubject => ({ key: `${connectionId}:${serial}`, name });
export const printerName = (link: { machine_label: string | null; remote_device_name: string | null; remote_device_id: string }) => link.machine_label || link.remote_device_name || link.remote_device_id;

async function ask<T>(orgId: string, action: string, args: object): Promise<T> {
  return (await platform().integrations.invokeConnector(DISCORD_SERVER_CONNECTOR, { orgId, rowId: "", credentials: {}, args: args as Record<string, unknown> }, action)) as T;
}

const sentence = (f: DiscordChannelFailure) => f.message;

/** Ask for the channel of each subject, making what is missing. Says no, with
 *  the reason, before making any when the set would not fit. */
export async function ensureChannels(orgId: string, t: TemplateDestination, subjects: DiscordSubject[]): Promise<EnsureSubjectChannelsResult> {
  const args: EnsureSubjectChannelsArgs = { server_id: t.server_id, category_id: t.category_id, owner_key: t.owner_key, pattern: t.pattern, subjects };
  return ask<EnsureSubjectChannelsResult>(orgId, DISCORD_SERVER_ACTIONS.ensureSubjectChannels, args);
}

/** Post one update to a printer's channel, making the channel first if the
 *  printer has none. Throws with Discord's reason, so the caller's try/catch sees it. */
export async function postToPrinterChannel(orgId: string, t: TemplateDestination, subject: DiscordSubject, message: { embeds: unknown[]; photo: Buffer | null }): Promise<void> {
  let channelId = t.channel_id;
  if (t.per === "printer") {
    const ensured = await ensureChannels(orgId, t, [subject]);
    if (!ensured.ok) throw new Error(`discord: ${sentence(ensured)}`);
    channelId = ensured.channels[subject.key]?.channel_id;
  }
  if (!channelId) throw new Error("discord: the printer's channel could not be found");
  const args: PostToChannelArgs = { channel_id: channelId, embeds: message.embeds, photo_b64: message.photo ? message.photo.toString("base64") : null };
  const posted = await ask<SimpleChannelResult>(orgId, DISCORD_SERVER_ACTIONS.postToChannel, args);
  if (!posted.ok) throw new Error(`discord: ${sentence(posted)}`);
}

interface LinkLike {
  connection_id: string;
  remote_device_id: string;
  machine_label: string | null;
  remote_device_name: string | null;
}

/** The enabled template destinations whose rules cover this printer. */
async function destinationsFor(db: Kysely<DigifabDB>, orgId: string, connectionId: string, serial: string): Promise<TemplateDestination[]> {
  const rules = await db
    .selectFrom("digifab_print_rules as r")
    .innerJoin("digifab_channels as c", "c.id", "r.channel_id")
    .select(["c.id as channel_id", "c.credentials_enc", "r.scope_type", "r.scope_value"])
    .where("r.enabled", "=", true)
    .where("c.enabled", "=", true)
    .where("c.kind", "=", TEMPLATE_KIND)
    .execute();
  const me = `${connectionId}:${serial}`;
  const seen = new Set<string>();
  const out: TemplateDestination[] = [];
  for (const r of rules) {
    if (!scopeMatches(r.scope_type, r.scope_value, me, { tags: [], family: [] })) continue;
    if (seen.has(r.channel_id)) continue;
    seen.add(r.channel_id);
    const t = asTemplate(await platform().integrations.decryptCredentials(orgId, r.credentials_enc));
    if (t?.per === "printer") out.push(t);
  }
  return out;
}

/** Only a connection that reports a printer's telemetry has print updates. */
export async function isUpdatingPrinter(orgId: string, connectionId: string): Promise<boolean> {
  try {
    const row = await platform().devices.connections().getInternal(orgId, connectionId);
    return row?.type === "bambu";
  } catch {
    return false;
  }
}

async function say(orgId: string, what: string, diff: Record<string, unknown>): Promise<void> {
  try {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<unknown>;
    await platform().activity.transaction(orgId, db, async (_trx, log) => {
      await log({ orgId, userId: null, action: what, ref: { module: "digifab", entityType: "print-update-channel", entityId: String(diff.printer ?? "printer") }, diff });
    });
  } catch {
    /* history is best-effort here: the failure is also in the log below */
  }
}

/** A printer joined the farm (linked to a machine): make its channel in each
 *  template destination that covers it. A refusal (a Discord cap, a rate limit)
 *  is written to the workspace's history with its reason; the first update
 *  asks again, so nothing is lost by it. */
export async function printerJoined(db: Kysely<DigifabDB>, orgId: string, link: LinkLike): Promise<void> {
  if (!(await isUpdatingPrinter(orgId, link.connection_id))) return;
  const subject = printerSubject(link.connection_id, link.remote_device_id, printerName(link));
  for (const t of await destinationsFor(db, orgId, link.connection_id, link.remote_device_id)) {
    try {
      const r = await ensureChannels(orgId, t, [subject]);
      if (!r.ok) await say(orgId, "print-update-channel_blocked", { printer: subject.name, reason: r.message });
      else if (r.created) await say(orgId, "print-update-channel_made", { printer: subject.name, channel: r.channels[subject.key]?.name });
    } catch (e) {
      console.warn(`[digifab] print-update channel for ${subject.name}: ${(e as Error).message}`);
    }
  }
}

/** A printer's name changed: its channels follow. */
export async function printerRenamed(db: Kysely<DigifabDB>, orgId: string, link: LinkLike): Promise<void> {
  if (!(await isUpdatingPrinter(orgId, link.connection_id))) return;
  const subject = printerSubject(link.connection_id, link.remote_device_id, printerName(link));
  for (const t of await destinationsFor(db, orgId, link.connection_id, link.remote_device_id)) {
    try {
      const args: RenameSubjectChannelArgs = { server_id: t.server_id, owner_key: t.owner_key, subject, pattern: t.pattern };
      const r = await ask<SimpleChannelResult>(orgId, DISCORD_SERVER_ACTIONS.renameSubjectChannel, args);
      if (!r.ok) await say(orgId, "print-update-channel_blocked", { printer: subject.name, reason: r.message });
    } catch (e) {
      console.warn(`[digifab] print-update channel rename for ${subject.name}: ${(e as Error).message}`);
    }
  }
}

/** A printer left the farm: its channels are archived, never deleted. The rules
 *  that covered it are read BEFORE the link goes, so call this first. */
export async function printerLeft(db: Kysely<DigifabDB>, orgId: string, link: LinkLike): Promise<void> {
  if (!(await isUpdatingPrinter(orgId, link.connection_id))) return;
  const subject = printerSubject(link.connection_id, link.remote_device_id, printerName(link));
  for (const t of await destinationsFor(db, orgId, link.connection_id, link.remote_device_id)) {
    try {
      const args: ArchiveSubjectChannelArgs = { server_id: t.server_id, owner_key: t.owner_key, subject_key: subject.key };
      const r = await ask<SimpleChannelResult>(orgId, DISCORD_SERVER_ACTIONS.archiveSubjectChannel, args);
      if (!r.ok) await say(orgId, "print-update-channel_blocked", { printer: subject.name, reason: r.message });
      else if (r.changed) await say(orgId, "print-update-channel_archived", { printer: subject.name });
    } catch (e) {
      console.warn(`[digifab] print-update channel archive for ${subject.name}: ${(e as Error).message}`);
    }
  }
}

/** Saving a rule that points at a template: make the channels of every printer
 *  it covers now, as one set. Returns the reason when the set would not fit, with
 *  nothing made, so the rule is refused whole instead of covering some printers. */
export async function prepareTemplateRule(db: Kysely<DigifabDB>, orgId: string, t: TemplateDestination, scope: { type: string; value: string | null }): Promise<{ ok: true; created: number } | { ok: false; message: string }> {
  if (t.per !== "printer") return { ok: true, created: 0 };
  const links = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id", "machine_label", "remote_device_name"]).execute();
  const subjects: DiscordSubject[] = [];
  for (const l of links) {
    if (!scopeMatches(scope.type, scope.value, `${l.connection_id}:${l.remote_device_id}`, { tags: [], family: [] })) continue;
    if (!(await isUpdatingPrinter(orgId, l.connection_id))) continue;
    subjects.push(printerSubject(l.connection_id, l.remote_device_id, printerName(l)));
  }
  if (!subjects.length) return { ok: true, created: 0 };
  const r = await ensureChannels(orgId, t, subjects);
  return r.ok ? { ok: true, created: r.created } : { ok: false, message: r.message };
}

/** The one place a destination's category (or its one channel) is checked against the linked server. */
export async function checkTarget(orgId: string, serverId: string, target: { category_id: string } | { channel_id: string }): Promise<{ ok: true } | { ok: false; message: string }> {
  const r = await ask<{ ok: true } | DiscordChannelFailure>(orgId, DISCORD_SERVER_ACTIONS.checkCategory, { server_id: serverId, ...target });
  return r.ok ? { ok: true } : { ok: false, message: r.message };
}
