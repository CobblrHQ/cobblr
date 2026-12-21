// /api/v1/orgs/:slug/modules/core-integrations/discord —
// the linked Discord servers and the channels Cobblr manages in them (#9912).
// Linking itself goes through Discord's own authorization screen, served by the
// kernel (api/src/routes/discord-servers.ts), because Discord sends the person
// back to one fixed address. Everything after the link is here.
//
// No route returns a token: the bot's token is server configuration and is
// never read by a page.

import { Router } from "express";
import { z } from "zod";
import { actorId, tenantDb, tenantContext } from "../db.js";
import { byName } from "@cobblr/platform-contract/name-order";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { discordDepsFor, kyselyDiscordStore } from "../discord/store.js";
import { discordServersConfigured } from "../discord/rest.js";
import { archiveChannel, createCategory, createChannel, moveChannel, renameChannel, setHandedOver, syncServer, type Done } from "../discord/servers.js";
import { unlinkServer } from "../discord/unlink.js";

export const discordServersRouter = Router({ mergeParams: true });

const STATUS: Record<string, number> = { not_found: 404, not_managed: 409, cap_server: 409, cap_category: 409, rate_limited: 429, bad_name: 400, discord_error: 502 };
function answer<T extends object>(res: import("express").Response, r: Done<T>, ok = 200): void {
  if (r.ok) return void res.status(ok).json(r);
  if (r.code === "rate_limited" && r.retryAfterSec) res.setHeader("retry-after", String(Math.ceil(r.retryAfterSec)));
  res.status(STATUS[r.code] ?? 400).json({ error: { code: r.code, message: r.message } });
}
const notConfigured = (res: import("express").Response) => res.status(409).json({ error: { code: "not_configured", message: "This server has no Discord bot configured. The operator sets it; Setup says what." } });

const channelView = (c: { id: string; discord_id: string; kind: string; name: string; parent_id: string | null; position: number; managed: boolean; managed_by: string | null; owner_key: string | null; subject_key: string | null; archived_at: Date | null }) => ({
  id: c.id, discord_id: c.discord_id, kind: c.kind, name: c.name, parent_id: c.parent_id, position: c.position,
  managed: c.managed, managed_by: c.managed_by, for_a_rule: Boolean(c.owner_key), archived: Boolean(c.archived_at),
});

discordServersRouter.get(
  "/status",
  asyncHandler(async (_req, res) => {
    const c = discordServersConfigured();
    res.json({ configured: c.ok, missing: c.missing });
  }),
);

discordServersRouter.get(
  "/servers",
  asyncHandler(async (req, res) => {
    const rows = await tenantDb(req).selectFrom("core_integrations_discord_servers").select(["id", "guild_id", "name", "last_synced_at", "last_sync_error", "created_at"]).orderBy(byName("name")).execute();
    res.json({ items: rows });
  }),
);

discordServersRouter.get(
  "/servers/:id/channels",
  asyncHandler(async (req, res) => {
    const db = tenantDb(req);
    const server = await db.selectFrom("core_integrations_discord_servers").select("id").where("id", "=", req.params.id!).executeTakeFirst();
    if (!server) return void res.status(404).json({ error: { code: "not_found", message: "that server is not linked to this workspace" } });
    const rows = (await kyselyDiscordStore(db).channels(server.id)).filter((c) => !c.gone_at);
    res.json({ items: rows.map(channelView) });
  }),
);

// AI-ACTION: core-integrations:sync-discord-server
discordServersRouter.post(
  "/servers/:id/sync",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-integrations:sync-discord-server"))) return;
    const deps = await discordDepsFor(tenantContext(req).org.id, null);
    if (!deps) return void notConfigured(res);
    answer(res, await syncServer(deps, req.params.id!));
  }),
);

const Name = z.object({ name: z.string().min(1).max(100) });
const NewChannel = Name.extend({ category_id: z.string().max(40).nullable().optional() });
const Rename = Name;
const Move = z.object({ category_id: z.string().max(40).nullable() });
const Hand = z.object({ handed: z.boolean() });

// AI-ACTION: core-integrations:create-discord-category
discordServersRouter.post(
  "/servers/:id/categories",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-integrations:create-discord-category"))) return;
    const p = Name.safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    const deps = await discordDepsFor(tenantContext(req).org.id, actorId(req));
    if (!deps) return void notConfigured(res);
    answer(res, await createCategory(deps, req.params.id!, p.data.name), 201);
  }),
);

// AI-ACTION: core-integrations:create-discord-channel
discordServersRouter.post(
  "/servers/:id/channels",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-integrations:create-discord-channel"))) return;
    const p = NewChannel.safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    const deps = await discordDepsFor(tenantContext(req).org.id, actorId(req));
    if (!deps) return void notConfigured(res);
    answer(res, await createChannel(deps, req.params.id!, { name: p.data.name, categoryId: p.data.category_id ?? null }), 201);
  }),
);

// AI-ACTION: core-integrations:rename-discord-channel
discordServersRouter.post(
  "/channels/:id/rename",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-integrations:rename-discord-channel"))) return;
    const p = Rename.safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    const deps = await discordDepsFor(tenantContext(req).org.id, actorId(req));
    if (!deps) return void notConfigured(res);
    answer(res, await renameChannel(deps, req.params.id!, p.data.name));
  }),
);

// AI-ACTION: core-integrations:move-discord-channel
discordServersRouter.post(
  "/channels/:id/move",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-integrations:move-discord-channel"))) return;
    const p = Move.safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    const deps = await discordDepsFor(tenantContext(req).org.id, actorId(req));
    if (!deps) return void notConfigured(res);
    answer(res, await moveChannel(deps, req.params.id!, p.data.category_id));
  }),
);

// AI-ACTION: core-integrations:archive-discord-channel
discordServersRouter.post(
  "/channels/:id/archive",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-integrations:archive-discord-channel"))) return;
    const deps = await discordDepsFor(tenantContext(req).org.id, actorId(req));
    if (!deps) return void notConfigured(res);
    answer(res, await archiveChannel(deps, req.params.id!));
  }),
);

// AI-ACTION: core-integrations:hand-over-discord-channel
discordServersRouter.post(
  "/channels/:id/hand-over",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-integrations:hand-over-discord-channel"))) return;
    const p = Hand.safeParse(req.body);
    if (!p.success) return void badBody(res, p.error);
    const deps = await discordDepsFor(tenantContext(req).org.id, actorId(req));
    if (!deps) return void notConfigured(res);
    answer(res, await setHandedOver(deps, req.params.id!, p.data.handed));
  }),
);

// AI-ACTION: core-integrations:unlink-discord-server
discordServersRouter.post(
  "/servers/:id/unlink",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "core-integrations:unlink-discord-server"))) return;
    const db = tenantDb(req);
    const server = await db.selectFrom("core_integrations_discord_servers").select(["id", "guild_id", "name", "archive_category_id"]).where("id", "=", req.params.id!).executeTakeFirst();
    if (!server) return void res.status(404).json({ error: { code: "not_found", message: "that server is not linked to this workspace" } });
    await unlinkServer(db, tenantContext(req).org.id, server);
    res.status(204).end();
  }),
);
