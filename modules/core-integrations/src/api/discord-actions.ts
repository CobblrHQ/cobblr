// The Discord server actions (core-integrations:*-discord-*): the handlers
// their manifest entries name, wired in ./index.ts. Each does what the Setup
// screen's button does (routes in ./discord-servers.ts): same service, same
// refusals. Archive acts outside the workspace and cannot be put back by an
// Undo, so it is not undoable: the assistant offers it for a person to confirm.
import { byName } from "@cobblr/platform-contract/name-order";
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { CoreIntegrationsDB } from "../db.js";
import { discordDepsFor, kyselyDiscordStore } from "../discord/store.js";
import { archiveChannel, createCategory, createChannel, moveChannel, renameChannel, setHandedOver, syncServer, type ChannelRow, type DiscordDeps, type Fail, type ServerRow } from "../discord/servers.js";
import { unlinkServer } from "../discord/unlink.js";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const refuse = (f: Fail) => ({ ok: false as const, error: f.message });
const NOT_CONFIGURED = { ok: false as const, error: "This server has no Discord bot configured, so Cobblr cannot manage Discord channels. Setup, Discord servers, says what the operator sets." };

async function dbOf(orgId: string) {
  return (await platform().tenants.getDb(orgId)) as Kysely<CoreIntegrationsDB>;
}

/** A server by its name, its Discord id or Cobblr's id; the only one when none is named. */
export async function pickServer(db: Kysely<CoreIntegrationsDB>, named: string): Promise<{ server: ServerRow } | { error: string }> {
  const rows = await db.selectFrom("core_integrations_discord_servers").select(["id", "guild_id", "name", "archive_category_id"]).execute();
  if (!rows.length) return { error: "No Discord server is linked to this workspace. Link one in Setup, Discord servers." };
  if (!named) return rows.length === 1 ? { server: rows[0]! } : { error: `Say which server: ${rows.map((r) => r.name).join(", ")}.` };
  const hit = rows.filter((r) => r.id === named || r.guild_id === named || r.name.toLowerCase() === named.toLowerCase());
  if (hit.length === 1) return { server: hit[0]! };
  return { error: hit.length ? `More than one server is called "${named}".` : `No linked server called "${named}". There is ${rows.map((r) => r.name).join(", ")}.` };
}

/** A channel or category by name (or id) in one server. */
export async function pickChannel(deps: DiscordDeps, serverId: string, named: string, kind?: ChannelRow["kind"]): Promise<{ channel: ChannelRow } | { error: string }> {
  if (!named) return { error: kind === "category" ? "Say which category." : "Say which channel." };
  await syncServer(deps, serverId);
  const rows = (await deps.store.channels(serverId)).filter((c) => !c.gone_at && (!kind || c.kind === kind));
  const want = named.replace(/^#/, "").toLowerCase();
  const hit = rows.filter((c) => c.id === named || c.discord_id === named || c.name.toLowerCase() === want);
  if (hit.length === 1) return { channel: hit[0]! };
  return { error: hit.length ? `More than one ${kind === "category" ? "category" : "channel"} is called "${named}".` : `No ${kind === "category" ? "category" : "channel"} called "${named}" in that server.` };
}

async function prepared(orgId: string, userId: string | null, args: Record<string, unknown> | undefined) {
  const deps = await discordDepsFor(orgId, userId);
  if (!deps) return { stop: NOT_CONFIGURED } as const;
  const db = await dbOf(orgId);
  const s = await pickServer(db, str(args?.server));
  if ("error" in s) return { stop: { ok: false as const, error: s.error } } as const;
  return { deps, db, server: s.server } as const;
}

export function registerDiscordServerActions(): void {
  platform().actions.registerHandler("core-integrations.show-discord-servers", async (ctx) => {
    const db = await dbOf(ctx.orgId);
    const servers = await db.selectFrom("core_integrations_discord_servers").select(["id", "guild_id", "name", "last_synced_at", "last_sync_error"]).orderBy(byName("name")).execute();
    const store = kyselyDiscordStore(db);
    const out = [];
    for (const s of servers) {
      const channels = (await store.channels(s.id)).filter((c) => !c.gone_at);
      out.push({ server: s.name, linked: true, last_synced_at: s.last_synced_at, last_sync_error: s.last_sync_error, categories: channels.filter((c) => c.kind === "category").map((c) => ({ name: c.name, managed: c.managed })), channels: channels.filter((c) => c.kind === "text").map((c) => ({ name: c.name, category: channels.find((k) => k.discord_id === c.parent_id)?.name ?? null, managed: c.managed, managed_by: c.managed_by, archived: Boolean(c.archived_at), for: c.subject_key ? "a rule" : null })) });
    }
    return { ok: true, summary: servers.length ? `${servers.length} linked Discord server${servers.length === 1 ? "" : "s"}.` : "No Discord server is linked to this workspace.", data: { servers: out } };
  });

  platform().actions.registerHandler("core-integrations.sync-discord-server", async (ctx) => {
    const p = await prepared(ctx.orgId, ctx.userId, ctx.args);
    if ("stop" in p) return p.stop;
    const r = await syncServer(p.deps, p.server.id);
    return r.ok ? { ok: true, summary: `Read ${r.channels} categories and channels from ${p.server.name}.`, data: { server: p.server.id, channels: r.channels } } : refuse(r);
  });

  platform().actions.registerHandler("core-integrations.create-discord-category", async (ctx) => {
    const p = await prepared(ctx.orgId, ctx.userId, ctx.args);
    if ("stop" in p) return p.stop;
    const r = await createCategory(p.deps, p.server.id, str(ctx.args?.name));
    return r.ok ? { ok: true, summary: `Made the category ${r.channel.name} in ${p.server.name}.`, data: { channel: r.channel.id } } : refuse(r);
  });

  platform().actions.registerHandler("core-integrations.create-discord-channel", async (ctx) => {
    const p = await prepared(ctx.orgId, ctx.userId, ctx.args);
    if ("stop" in p) return p.stop;
    let categoryId: string | null = null;
    if (str(ctx.args?.category)) {
      const c = await pickChannel(p.deps, p.server.id, str(ctx.args?.category), "category");
      if ("error" in c) return { ok: false as const, error: c.error };
      categoryId = c.channel.discord_id;
    }
    const r = await createChannel(p.deps, p.server.id, { name: str(ctx.args?.name), categoryId });
    return r.ok ? { ok: true, summary: `Made #${r.channel.name} in ${p.server.name}.`, data: { channel: r.channel.id } } : refuse(r);
  });
  platform().actions.registerHandler("core-integrations.rename-discord-channel", async (ctx) => {
    const p = await prepared(ctx.orgId, ctx.userId, ctx.args);
    if ("stop" in p) return p.stop;
    const c = await pickChannel(p.deps, p.server.id, str(ctx.args?.channel));
    if ("error" in c) return { ok: false as const, error: c.error };
    const r = await renameChannel(p.deps, c.channel.id, str(ctx.args?.name));
    return r.ok ? { ok: true, summary: `Renamed #${r.previous} to #${r.channel.name}.`, data: { channel: r.channel.id, previous: r.previous } } : refuse(r);
  });
  platform().actions.registerHandler("core-integrations.move-discord-channel", async (ctx) => {
    const p = await prepared(ctx.orgId, ctx.userId, ctx.args);
    if ("stop" in p) return p.stop;
    const c = await pickChannel(p.deps, p.server.id, str(ctx.args?.channel), "text");
    if ("error" in c) return { ok: false as const, error: c.error };
    let categoryId: string | null = null;
    if (str(ctx.args?.category)) {
      const k = await pickChannel(p.deps, p.server.id, str(ctx.args?.category), "category");
      if ("error" in k) return { ok: false as const, error: k.error };
      categoryId = k.channel.discord_id;
    }
    const r = await moveChannel(p.deps, c.channel.id, categoryId);
    return r.ok ? { ok: true, summary: `Moved #${r.channel.name}${categoryId ? ` into ${str(ctx.args?.category)}` : " out of its category"}.`, data: { channel: r.channel.id, previous_category: r.previous } } : refuse(r);
  });
  platform().actions.registerHandler("core-integrations.archive-discord-channel", async (ctx) => {
    const p = await prepared(ctx.orgId, ctx.userId, ctx.args);
    if ("stop" in p) return p.stop;
    const c = await pickChannel(p.deps, p.server.id, str(ctx.args?.channel), "text");
    if ("error" in c) return { ok: false as const, error: c.error };
    const r = await archiveChannel(p.deps, c.channel.id);
    return r.ok ? { ok: true, summary: `Archived #${r.channel.name}: moved to Archived, nothing posts there now. Nothing was deleted.`, data: { channel: r.channel.id } } : refuse(r);
  });

  platform().actions.registerHandler("core-integrations.hand-over-discord-channel", async (ctx) => {
    const p = await prepared(ctx.orgId, ctx.userId, ctx.args);
    if ("stop" in p) return p.stop;
    const c = await pickChannel(p.deps, p.server.id, str(ctx.args?.channel));
    if ("error" in c) return { ok: false as const, error: c.error };
    const handed = ctx.args?.handed === true || ctx.args?.handed === "true";
    const r = await setHandedOver(p.deps, c.channel.id, handed);
    return r.ok ? { ok: true, summary: handed ? `#${r.channel.name} is handed over: Cobblr may rename, move and archive it.` : `#${r.channel.name} is Cobblr's no more: it will not be changed.`, data: { channel: r.channel.id, handed } } : refuse(r);
  });
  platform().actions.registerHandler("core-integrations.unlink-discord-server", async (ctx) => {
    const db = await dbOf(ctx.orgId);
    const s = await pickServer(db, str(ctx.args?.server));
    if ("error" in s) return { ok: false as const, error: s.error };
    await unlinkServer(db, ctx.orgId, s.server);
    return { ok: true, summary: `${s.server.name} is unlinked. Its channels stay in Discord, untouched.` };
  });
}
