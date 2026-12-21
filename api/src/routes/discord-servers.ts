// Adding the Cobblr bot to a Discord server (#9912): the two halves of Discord's
// own authorization screen. Everything after the link (the server's channels,
// the ones Cobblr manages) is the core-integrations module's
// /orgs/:slug/modules/core-integrations/discord routes.
//
//   POST /orgs/:slug/discord/servers/link   → { url } to open Discord's screen
//   GET  /discord/server-callback           → Discord sends the person back here
//
// Discord returns to one fixed address, so the callback cannot carry a
// workspace slug; the signed state does. The server it names is read from
// Discord's answer to the code, never from the query string.

import { Router } from "express";
import { sql } from "kysely";
import { requireAuth } from "../auth/middleware.js";
import { withTenant } from "../middleware/tenant.js";
import { requireRole } from "../auth/capability.js";
import { meta } from "../db/meta.js";
import { getTenantDb } from "../db/tenant.js";
import { publicBaseUrl } from "../platform/public-url.js";
import { discordServerAuthorizeUrl, discordServerLinkConfigured, discordServerRedirectUri, exchangeCodeForGuild, signServerLinkState, verifyServerLinkState } from "../platform/discord-oauth.js";

export const discordServersRouter = Router({ mergeParams: true });
export const discordServerCallbackRouter = Router();

discordServersRouter.get("/link-info", requireAuth, withTenant, async (_req, res) => {
  res.json({ configured: discordServerLinkConfigured(), redirect_uri: discordServerRedirectUri() || null });
});

// AI-REACH: exempt — opens Discord's own authorization screen, where the person adds the bot to their server with their own Discord login; the assistant cannot press it
discordServersRouter.post("/servers/link", requireAuth, withTenant, async (req, res, next) => {
  try {
    if (!requireRole(req, res, "owner", "admin")) return;
    if (!discordServerLinkConfigured()) {
      res.status(409).json({ error: { code: "not_configured", message: "This server has no Discord app configured for adding the bot to a server. The operator sets DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET." } });
      return;
    }
    const t = req.tenant!;
    const state = await signServerLinkState({ userId: req.session!.id, orgId: t.org.id, slug: t.org.slug });
    res.json({ url: discordServerAuthorizeUrl(state) });
  } catch (err) {
    next(err);
  }
});

// A browser redirect: never a 4xx page, the outcome rides the query string.
discordServerCallbackRouter.get("/discord/server-callback", requireAuth, async (req, res, next) => {
  const back = (slug: string | null, outcome: string) => res.redirect(`${publicBaseUrl()}/configuration/integrations?discord_server=${outcome}${slug ? `&workspace=${encodeURIComponent(slug)}` : ""}#discord-servers`);
  try {
    const state = typeof req.query.state === "string" ? await verifyServerLinkState(req.query.state) : null;
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!state || state.userId !== req.session!.id || !code) return back(state?.slug ?? null, "error");
    const guild = await exchangeCodeForGuild(code);
    if (!guild) return back(state.slug, "error");
    const claimed = await meta
      .insertInto("discord_linked_servers")
      .values({ guild_id: guild.id, org_id: state.orgId, linked_by: state.userId })
      .onConflict((oc) => oc.column("guild_id").doNothing())
      .returning("guild_id")
      .executeTakeFirst();
    if (!claimed) {
      const owner = await meta.selectFrom("discord_linked_servers").select("org_id").where("guild_id", "=", guild.id).executeTakeFirst();
      if (owner?.org_id !== state.orgId) return back(state.slug, "taken");
    }
    const db = await getTenantDb(state.orgId);
    await sql`
      insert into core_integrations_discord_servers (guild_id, name, linked_by, permissions)
      values (${guild.id}, ${guild.name}, ${state.userId}, ${guild.permissions})
      on conflict (guild_id) do update set name = excluded.name, permissions = excluded.permissions, updated_at = now()`.execute(db);
    return back(state.slug, "linked");
  } catch (err) {
    next(err);
  }
});
