import { connectedServiceFetch } from "@cobblr/platform-contract/connected-service-fetch";
// Discord OAuth (`identify` scope) for the discord_dm notification channel.
// Links a user's Discord identity so the bot can DM them. All env-gated: open
// core / self-host without a Discord app just doesn't show the option.
//
//   start    → discordAuthorizeUrl(state)  (state = short-lived signed token
//              binding the flow to the user, CSRF-safe)
//   callback → exchangeCodeForIdentity(code) → { id, username }
//
// The DM itself goes through the bot (sendDiscordDm); this module only resolves
// WHO. `||` not `??` for env defaults (core docs/architecture/platform-spec.md §14.6).

// EGRESS-FILE: vendor-fixed - Discord's OAuth endpoints, written in the code
import { SignJWT, jwtVerify } from "jose";
import { env } from "../env.js";
import { publicBaseUrl } from "./public-url.js";
import { discordDmConfigured } from "./discord-bot-trigger.js";
import { DISCORD_BOT_PERMISSION_BITS } from "@cobblr/platform-contract/discord-server-channels";

const CLIENT_ID = process.env.DISCORD_CLIENT_ID || "";
const CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || "";
// Must match a redirect registered on the Discord app. Defaults to the public
// base + the callback route when PUBLIC_BASE_URL is set.
const REDIRECT_URI =
  process.env.DISCORD_REDIRECT_URI ||
  (publicBaseUrl() ? `${publicBaseUrl()}/api/v1/me/discord/oauth-callback` : "");

const STATE_ALG = "HS256";
const STATE_AUD = "discord-oauth";
const STATE_TTL_SECONDS = 10 * 60;

export function discordOAuthConfigured(): boolean {
  return Boolean(CLIENT_ID && CLIENT_SECRET && REDIRECT_URI);
}

/** Whether connecting Discord can finish on this server: the app that says
 *  who you are, AND the bot that sends the test message proving a DM reaches
 *  you. Either alone is a connect that starts and never completes, so every
 *  "Connect Discord" door asks this (as `configured` on /me/discord). */
export function discordConnectConfigured(): boolean {
  return discordOAuthConfigured() && discordDmConfigured();
}

/** The Discord APPLICATION currently configured, as its client id.
 *
 *  A DM channel belongs to a bot, not to Cobblr. Swap the app and every stored
 *  `verified` becomes a claim about a bot that is no longer sending — one that
 *  fails silently, because an undeliverable DM is recorded as an outcome and
 *  nothing else. So verification is stamped with the app that proved it, and a
 *  mismatch means re-prove rather than assume.
 *
 *  "" when unconfigured, which reads as "no app", never as "matches". */
export function discordAppId(): string {
  return CLIENT_ID;
}

/** Sign a short-lived state token binding the OAuth round-trip to one user. */
export async function signOAuthState(userId: string, binding: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ cb: binding })
    .setProtectedHeader({ alg: STATE_ALG })
    .setIssuer("cobblr")
    .setAudience(STATE_AUD)
    .setSubject(userId)
    .setIssuedAt(now)
    .setExpirationTime(now + STATE_TTL_SECONDS)
    .sign(new TextEncoder().encode(env.JWT_SECRET));
}

/** Verify a state token; returns the bound user id and the hash of the
 *  browser cookie that must come back with it, or null. */
export async function verifyOAuthState(state: string): Promise<{ userId: string; binding: string | null } | null> {
  try {
    const { payload } = await jwtVerify(state, new TextEncoder().encode(env.JWT_SECRET), {
      issuer: "cobblr",
      audience: STATE_AUD,
      algorithms: [STATE_ALG],
    });
    return typeof payload.sub === "string" ? { userId: payload.sub, binding: typeof payload.cb === "string" ? payload.cb : null } : null;
  } catch {
    return null;
  }
}

export function discordAuthorizeUrl(state: string): string {
  const p = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: "identify",
    state,
    prompt: "consent",
  });
  return `https://discord.com/oauth2/authorize?${p.toString()}`;
}

export interface DiscordIdentity {
  id: string;
  username: string;
}

/** Exchange the OAuth code for a token, then fetch the user's identity. Returns
 *  null on any failure (caller surfaces a friendly error). */
export async function exchangeCodeForIdentity(code: string): Promise<DiscordIdentity | null> {
  try {
    const tokenRes = await connectedServiceFetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
      }),
    });
    if (!tokenRes.ok) return null;
    const tok = (await tokenRes.json()) as { access_token?: string };
    if (!tok.access_token) return null;
    const meRes = await connectedServiceFetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    if (!meRes.ok) return null;
    const u = (await meRes.json()) as { id?: string; username?: string; global_name?: string };
    if (!u.id) return null;
    return { id: String(u.id), username: String(u.global_name || u.username || "discord-user") };
  } catch {
    return null;
  }
}

// ── Adding the bot to a server (#9912) ─────────────────────────────────────────
// A workspace owner adds the Cobblr bot to a Discord server through Discord's
// own authorization screen, asking only for the permissions in
// DISCORD_BOT_PERMISSION_BITS. Discord sends the person back here with a code;
// exchanging it (with the app's secret) answers which server the bot was added
// to, which is the proof the person really had the right to add it there. The
// server named in the query string alone is never trusted.

const SERVER_REDIRECT_URI =
  process.env.DISCORD_SERVER_REDIRECT_URI ||
  (publicBaseUrl() ? `${publicBaseUrl()}/api/v1/discord/server-callback` : "");
const SERVER_STATE_AUD = "discord-server-link";

/** The app (client id and secret) and a redirect address to register on it. */
export function discordServerLinkConfigured(): boolean {
  return Boolean(CLIENT_ID && CLIENT_SECRET && SERVER_REDIRECT_URI);
}

/** The address Discord must be told about (Developer Portal, OAuth2, Redirects). */
export function discordServerRedirectUri(): string {
  return SERVER_REDIRECT_URI;
}

export async function signServerLinkState(b: { userId: string; orgId: string; slug: string }): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ org: b.orgId, slug: b.slug })
    .setProtectedHeader({ alg: STATE_ALG })
    .setIssuer("cobblr")
    .setAudience(SERVER_STATE_AUD)
    .setSubject(b.userId)
    .setIssuedAt(now)
    .setExpirationTime(now + STATE_TTL_SECONDS)
    .sign(new TextEncoder().encode(env.JWT_SECRET));
}

export async function verifyServerLinkState(state: string): Promise<{ userId: string; orgId: string; slug: string } | null> {
  try {
    const { payload } = await jwtVerify(state, new TextEncoder().encode(env.JWT_SECRET), { issuer: "cobblr", audience: SERVER_STATE_AUD, algorithms: [STATE_ALG] });
    if (typeof payload.sub !== "string" || typeof payload.org !== "string" || typeof payload.slug !== "string") return null;
    return { userId: payload.sub, orgId: payload.org, slug: payload.slug };
  } catch {
    return null;
  }
}

export function discordServerAuthorizeUrl(state: string): string {
  const p = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: SERVER_REDIRECT_URI,
    response_type: "code",
    scope: "bot",
    permissions: DISCORD_BOT_PERMISSION_BITS,
    state,
  });
  return `https://discord.com/oauth2/authorize?${p.toString()}`;
}

/** The server the bot was just added to, from the code Discord handed back. */
export async function exchangeCodeForGuild(code: string): Promise<{ id: string; name: string; permissions: string | null } | null> {
  try {
    const res = await connectedServiceFetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "authorization_code", code, redirect_uri: SERVER_REDIRECT_URI }),
    });
    if (!res.ok) return null;
    const tok = (await res.json()) as { guild?: { id?: string; name?: string }; scope?: string };
    if (!tok.guild?.id) return null;
    return { id: String(tok.guild.id), name: String(tok.guild.name || "Discord server"), permissions: DISCORD_BOT_PERMISSION_BITS };
  } catch {
    return null;
  }
}
