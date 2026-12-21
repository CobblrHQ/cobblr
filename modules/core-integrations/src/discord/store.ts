// The linked servers' tables, read and written through the DiscordStore the
// service in ./servers.ts speaks to. One store per workspace database.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { CoreIntegrationsDB } from "../db.js";
import { createDiscordRest, discordRest, type DiscordRest } from "./rest.js";
import type { ChannelRow, DiscordDeps, DiscordStore, ServerRow } from "./servers.js";

const CHANNEL_COLS = ["id", "server_id", "discord_id", "kind", "name", "parent_id", "position", "managed", "managed_by", "owner_key", "subject_key", "archived_at", "gone_at"] as const;
export const SERVER_COLS = ["id", "guild_id", "name", "archive_category_id"] as const;

export function kyselyDiscordStore(db: Kysely<CoreIntegrationsDB>): DiscordStore {
  return {
    getServer: async (id): Promise<ServerRow | null> => (await db.selectFrom("core_integrations_discord_servers").select(SERVER_COLS).where("id", "=", id).executeTakeFirst()) ?? null,
    setArchiveCategory: async (id, discordId) => {
      await db.updateTable("core_integrations_discord_servers").set({ archive_category_id: discordId, updated_at: new Date() }).where("id", "=", id).execute();
    },
    markSynced: async (id, o) => {
      await db.updateTable("core_integrations_discord_servers").set({ last_synced_at: new Date(), last_sync_error: o.error, ...(o.name ? { name: o.name } : {}), updated_at: new Date() }).where("id", "=", id).execute();
    },
    channels: async (serverId): Promise<ChannelRow[]> => db.selectFrom("core_integrations_discord_channels").select(CHANNEL_COLS).where("server_id", "=", serverId).orderBy("position").execute(),
    channel: async (id): Promise<ChannelRow | null> => (await db.selectFrom("core_integrations_discord_channels").select(CHANNEL_COLS).where("id", "=", id).executeTakeFirst()) ?? null,
    subjectChannel: async (serverId, ownerKey, subjectKey): Promise<ChannelRow | null> =>
      (await db.selectFrom("core_integrations_discord_channels").select(CHANNEL_COLS).where("server_id", "=", serverId).where("owner_key", "=", ownerKey).where("subject_key", "=", subjectKey).executeTakeFirst()) ?? null,
    insertChannel: async (row): Promise<ChannelRow> => db.insertInto("core_integrations_discord_channels").values(row).returning(CHANNEL_COLS).executeTakeFirstOrThrow(),
    updateChannel: async (id, patch) => {
      await db.updateTable("core_integrations_discord_channels").set({ ...patch, updated_at: new Date() }).where("id", "=", id).execute();
    },
  };
}

/** The service's dependencies for one workspace: its tables, the bot, and the
 *  workspace's history. Null when this server has no bot token. */
/** Every event a Discord channel change writes to the history, each with its sentence in activity-summary. */
type DiscordEvent =
  | "discord-category_created"
  | "discord-channel_created"
  | "discord-channel_renamed"
  | "discord-channel_moved"
  | "discord-channel_archived"
  | "discord-channel_handed_over"
  | "discord-channel_handed_back";

let depsForTests: ((orgId: string) => DiscordDeps | null) | null = null;
/** A test hands in a workspace's deps (a fake Discord and an in-memory store). */
export function setDiscordDepsForTests(f: ((orgId: string) => DiscordDeps | null) | null): void {
  depsForTests = f;
}

async function writeLine(db: Kysely<CoreIntegrationsDB>, orgId: string, userId: string | null, action: DiscordEvent, channelId: string | null, diff: Record<string, unknown>): Promise<void> {
  await platform().activity.transaction(orgId, db, async (_trx, log) => {
    await log({ orgId, userId, action, ref: { module: "core-integrations", entityType: "discord-channel", entityId: channelId ?? "server" }, diff });
  });
}

export async function discordDepsFor(orgId: string, userId: string | null, restOverride?: DiscordRest): Promise<DiscordDeps | null> {
  if (depsForTests) return depsForTests(orgId);
  const rest = restOverride ?? discordRest();
  if (!rest) return null;
  const db = (await platform().tenants.getDb(orgId)) as Kysely<CoreIntegrationsDB>;
  return {
    store: kyselyDiscordStore(db),
    rest,
    log: (e) => writeLine(db, orgId, userId, e.action as DiscordEvent, e.channelId, e.diff),
  };
}

export { createDiscordRest };
