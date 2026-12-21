// discord-server — the seam a module uses to manage channels in a linked
// Discord server (packages/platform-contract/src/discord-server-channels.ts).
// The actions are called by modules through invokeConnector, with the linked
// server as their target; there is no saved connection, so they are not offered
// as services (the assistant's reach is the Discord server actions in the
// manifest, which also name the server).

import {
  DISCORD_SERVER_ACTIONS,
  DISCORD_SERVER_CONNECTOR,
  type ArchiveSubjectChannelArgs,
  type CheckCategoryArgs,
  type CheckCategoryResult,
  type EnsureSubjectChannelsArgs,
  type EnsureSubjectChannelsResult,
  type PostToChannelArgs,
  type RenameSubjectChannelArgs,
  type SimpleChannelResult,
} from "@cobblr/platform-contract/discord-server-channels";
import { discordDepsFor } from "../discord/store.js";
import { archiveSubjectChannel, ensureSubjectChannels, postToChannel, renameSubjectChannel, syncServer, type Fail } from "../discord/servers.js";
import { registerOutboundConnector } from "../services.js";

const failure = (f: Fail) => ({ ok: false as const, code: f.code, message: f.message, ...(f.retryAfterSec ? { retry_after_sec: f.retryAfterSec } : {}) });
const notConfigured = { ok: false as const, code: "not_configured", message: "This server has no Discord bot configured, so Cobblr cannot manage Discord channels. Setup says what the operator sets." };

export function register(): void {
  registerOutboundConnector(
    {
      id: DISCORD_SERVER_CONNECTOR,
      label: "Discord server channels",
      describeCredentials: () => ({}),
      actions: [
        { id: DISCORD_SERVER_ACTIONS.ensureSubjectChannels, label: "Make a channel for each", description: "Make one channel per subject in a category of a linked server, once." },
        { id: DISCORD_SERVER_ACTIONS.renameSubjectChannel, label: "Rename a subject's channel" },
        { id: DISCORD_SERVER_ACTIONS.archiveSubjectChannel, label: "Archive a subject's channel" },
        { id: DISCORD_SERVER_ACTIONS.postToChannel, label: "Post to a managed channel" },
        { id: DISCORD_SERVER_ACTIONS.checkCategory, label: "Check a category is in a linked server" },
      ],
      invoke: async (ctx, actionId) => {
        const deps = await discordDepsFor(ctx.orgId, null);
        if (!deps) return notConfigured;
        if (actionId === DISCORD_SERVER_ACTIONS.ensureSubjectChannels) {
          const a = ctx.args as unknown as EnsureSubjectChannelsArgs;
          const r = await ensureSubjectChannels(deps, a.server_id, { ownerKey: a.owner_key, categoryId: a.category_id, pattern: a.pattern, subjects: a.subjects });
          if (!r.ok) return failure(r);
          const out: EnsureSubjectChannelsResult = { ok: true, created: r.created, channels: Object.fromEntries(Object.entries(r.channels).map(([k, c]) => [k, { channel_id: c.id, name: c.name }])) };
          return out;
        }
        if (actionId === DISCORD_SERVER_ACTIONS.renameSubjectChannel) {
          const a = ctx.args as unknown as RenameSubjectChannelArgs;
          const r = await renameSubjectChannel(deps, a.server_id, { ownerKey: a.owner_key, subjectKey: a.subject.key, subject: a.subject, pattern: a.pattern });
          return (r.ok ? { ok: true, changed: r.renamed } : failure(r)) satisfies SimpleChannelResult;
        }
        if (actionId === DISCORD_SERVER_ACTIONS.archiveSubjectChannel) {
          const a = ctx.args as unknown as ArchiveSubjectChannelArgs;
          const r = await archiveSubjectChannel(deps, a.server_id, { ownerKey: a.owner_key, subjectKey: a.subject_key });
          return (r.ok ? { ok: true, changed: r.archived } : failure(r)) satisfies SimpleChannelResult;
        }
        if (actionId === DISCORD_SERVER_ACTIONS.postToChannel) {
          const a = ctx.args as unknown as PostToChannelArgs;
          const r = await postToChannel(deps, a.channel_id, { embeds: a.embeds, photo: a.photo_b64 ? Buffer.from(a.photo_b64, "base64") : null });
          return (r.ok ? { ok: true, changed: r.posted } : failure(r)) satisfies SimpleChannelResult;
        }
        if (actionId === DISCORD_SERVER_ACTIONS.checkCategory) {
          const a = ctx.args as unknown as CheckCategoryArgs;
          const server = await deps.store.getServer(a.server_id);
          if (!server) return { ok: false, code: "not_found", message: "That Discord server is not linked to this workspace." } satisfies CheckCategoryResult;
          const synced = await syncServer(deps, a.server_id);
          if (!synced.ok) return failure(synced);
          const rows = await deps.store.channels(a.server_id);
          if (a.channel_id) {
            const ch = rows.find((c) => c.id === a.channel_id && c.kind === "text" && !c.gone_at && !c.archived_at);
            return (ch ? { ok: true, server: server.name, category: ch.name } : { ok: false, code: "not_found", message: `That channel is not open in ${server.name}.` }) satisfies CheckCategoryResult;
          }
          const cat = rows.find((c) => c.kind === "category" && c.discord_id === a.category_id && !c.gone_at);
          return (cat ? { ok: true, server: server.name, category: cat.name } : { ok: false, code: "not_found", message: `That category is not in ${server.name}.` }) satisfies CheckCategoryResult;
        }
        throw new Error(`discord-server: unknown action ${actionId}`);
      },
    },
    { service: false },
  );
}
