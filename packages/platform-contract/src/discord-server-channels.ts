// The seam a module uses to have channels made, renamed, archived and posted to
// in a Discord server the workspace has linked (#9912). Core-integrations
// registers the connector; a module such as digifab calls it through
// platform().integrations.invokeConnector and never imports core-integrations.
//
// A subject is the one thing a channel follows (a printer, a family, a tag),
// named by a key the caller owns. A channel is found again by (ownerKey,
// subjectKey), so asking twice makes one channel.

export const DISCORD_SERVER_CONNECTOR = "discord-server";

/** The least the Cobblr bot asks for when a server is added, on Discord's own
 *  authorization screen: View Channels, Manage Channels, Send Messages, Embed
 *  Links and Attach Files. Nothing else: no Administrator, no Manage Server,
 *  no Manage Roles, no Delete Messages. */
export const DISCORD_BOT_PERMISSION_BITS = String((1 << 10) | (1 << 4) | (1 << 11) | (1 << 14) | (1 << 15));

export const DISCORD_SERVER_ACTIONS = {
  resolveCategory: "resolve-category",
  ensureSubjectChannels: "ensure-subject-channels",
  renameSubjectChannel: "rename-subject-channel",
  archiveSubjectChannel: "archive-subject-channel",
  postToChannel: "post-to-channel",
  checkCategory: "check-category",
} as const;

export interface DiscordSubject {
  key: string;
  name: string;
}

export interface EnsureSubjectChannelsArgs {
  /** Cobblr's id for the linked server (core_integrations_discord_servers.id). */
  server_id: string;
  /** The Discord id of the category the channels go in. */
  category_id: string;
  /** Who owns these channels, e.g. `digifab:print-updates:<destination id>`. */
  owner_key: string;
  /** How a channel is named: `{{printer}}`, `{{family}}`, `{{tag}}`. */
  pattern: string;
  subjects: DiscordSubject[];
}

export interface RenameSubjectChannelArgs {
  server_id: string;
  owner_key: string;
  subject: DiscordSubject;
  pattern: string;
}

export interface ArchiveSubjectChannelArgs {
  server_id: string;
  owner_key: string;
  subject_key: string;
}

export interface CheckCategoryArgs {
  server_id: string;
  /** The Discord id of a category that must be in the server... */
  category_id?: string;
  /** ...or Cobblr's id of a text channel that must be there, open to post to. */
  channel_id?: string;
}
export type CheckCategoryResult = { ok: true; server: string; category: string } | DiscordChannelFailure;

export interface PostToChannelArgs {
  /** Cobblr's id for the channel row. */
  channel_id: string;
  embeds: unknown[];
  photo_b64?: string | null;
}

export type DiscordChannelFailure = { ok: false; code: string; message: string; retry_after_sec?: number };
export type EnsureSubjectChannelsResult =
  | { ok: true; created: number; channels: Record<string, { channel_id: string; name: string }> }
  | DiscordChannelFailure;
export type SimpleChannelResult = { ok: true; changed: boolean } | DiscordChannelFailure;

export interface ResolveCategoryResult {
  ok: true;
  server_id: string;
  category_id: string;
  server: string;
  category: string;
  subjects: Array<{ key: string; name: string }>;
  names: string[];
}

export function discordChannelName(raw: string): string {
  const name = raw.toLowerCase().replace(/[\s_]+/g, "-").replace(/[^\p{L}\p{N}-]+/gu, "").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
  return name || "channel";
}
