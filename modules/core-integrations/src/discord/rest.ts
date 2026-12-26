// Discord's REST API as the Cobblr bot, for managing a linked server's channels
// (#9912). The one place core calls discord.com with the bot's token.
//
// The token is server-side configuration, never stored in a workspace and never
// sent to a browser or a model: COBBLR_DISCORD_BOT_TOKEN, or a file named by
// COBBLR_DISCORD_BOT_TOKEN_FILE (the bot's own token file can be mounted into
// the api). Unset means "not configured", which Setup says, never a guess.
//
// This client has no way to delete a channel: there is no DELETE here, so no
// caller can ask for one. The destination is fixed to https://discord.com/api,
// and every id is checked to be a plain Discord snowflake before it joins a path.

// EGRESS-FILE: vendor-fixed - Discord's REST API, the address written in the code
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

export const DISCORD_API = "https://discord.com/api/v10";

/** Discord's own limits on a server's channels. */
export const MAX_CHANNELS_PER_SERVER = 500;
export const MAX_CHANNELS_PER_CATEGORY = 50;

export type DiscordChannelType = 0 | 4;
export interface DiscordChannel {
  id: string;
  type: number;
  name: string;
  parent_id: string | null;
  position: number;
  topic?: string | null;
}

export class DiscordApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = "DiscordApiError";
  }
}

export interface DiscordRest {
  subjectMarker?(serverId: string, subjectKey: string): string;
  guild(guildId: string): Promise<{ id: string; name: string }>;
  channels(guildId: string): Promise<DiscordChannel[]>;
  createChannel(guildId: string, o: { name: string; type: DiscordChannelType; parentId?: string | null; topic?: string }): Promise<DiscordChannel>;
  editChannel(channelId: string, o: { name?: string; parentId?: string | null }): Promise<DiscordChannel>;
  postMessage(channelId: string, o: { embeds: unknown[]; photo?: Buffer | null }): Promise<{ id: string }>;
}

const SNOWFLAKE = /^\d{5,25}$/;
function id(v: string): string {
  if (!SNOWFLAKE.test(v)) throw new Error("discord: not a Discord id");
  return v;
}

export function discordBotToken(): string {
  const direct = process.env.COBBLR_DISCORD_BOT_TOKEN || "";
  if (direct) return direct.trim();
  const file = process.env.COBBLR_DISCORD_BOT_TOKEN_FILE || "";
  if (!file) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/** Whether this server can manage Discord channels at all: a bot token, and the
 *  app that servers are linked through (the same client id Connect Discord uses). */
export function discordServersConfigured(): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!discordBotToken()) missing.push("COBBLR_DISCORD_BOT_TOKEN (or COBBLR_DISCORD_BOT_TOKEN_FILE)");
  if (!process.env.DISCORD_CLIENT_ID) missing.push("DISCORD_CLIENT_ID");
  if (!process.env.DISCORD_CLIENT_SECRET) missing.push("DISCORD_CLIENT_SECRET");
  return { ok: missing.length === 0, missing };
}

interface RouteSchedule { tail: Promise<void>; after: number }
const schedules = new Map<string, { routes: Map<string, RouteSchedule>; globalAfter: number }>();
export const DISCORD_CALL_TIMEOUT_MS = 15_000;

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function createDiscordRest(o: { token: string; fetchImpl?: FetchLike }): DiscordRest {
  const doFetch: FetchLike = o.fetchImpl ?? ((url, init) => fetch(url, init));
  const tokenSchedule = schedules.get(o.token) ?? { routes: new Map<string, RouteSchedule>(), globalAfter: 0 };
  schedules.set(o.token, tokenSchedule);
  async function call<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown, form?: FormData): Promise<T> {
    const url = `${DISCORD_API}${path}`;
    if (new URL(url).origin !== "https://discord.com") throw new Error("discord: the destination must be discord.com");
    const headers: Record<string, string> = { authorization: `Bot ${o.token}`, "user-agent": "Cobblr" };
    if (!form && body !== undefined) headers["content-type"] = "application/json";
    const deadline = Date.now() + DISCORD_CALL_TIMEOUT_MS;
    const route = `${method} ${path.replace(/(\/messages)\/[^/]+$/, "$1/:message")}`;
    const schedule = tokenSchedule.routes.get(route) ?? { tail: Promise.resolve(), after: 0 };
    tokenSchedule.routes.set(route, schedule);
    const previous = schedule.tail;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    schedule.tail = previous.then(() => turn);
    let waitingTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([previous, new Promise<never>((_resolve, reject) => {
        waitingTimer = setTimeout(() => reject(new DiscordApiError("Discord request timed out waiting for its route", 408)), DISCORD_CALL_TIMEOUT_MS);
      })]);
      if (waitingTimer) clearTimeout(waitingTimer);
      const delay = Math.max(schedule.after, tokenSchedule.globalAfter) - Date.now();
      if (delay >= deadline - Date.now()) throw new DiscordApiError("Discord asked this route to wait longer than this request can wait", 429, Math.ceil(delay / 1000));
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
      if (Date.now() >= deadline) throw new DiscordApiError("Discord request timed out waiting for its route", 408);
      const res = await doFetch(url, { method, headers, body: form ?? (body === undefined ? undefined : JSON.stringify(body)), signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      if (res.headers.get("x-ratelimit-remaining") === "0") {
        const seconds = Number(res.headers.get("x-ratelimit-reset-after") ?? 1);
        schedule.after = Date.now() + (Number.isFinite(seconds) ? Math.max(1, seconds) : 1) * 1000;
      }
      if (res.status === 429) {
        const j = (await res.json().catch(() => ({}))) as { retry_after?: number; global?: boolean };
        const after = Number(res.headers.get("retry-after") ?? j.retry_after ?? 1);
        schedule.after = Date.now() + (Number.isFinite(after) ? Math.max(1, after) : 1) * 1000;
        if (j.global === true) tokenSchedule.globalAfter = schedule.after;
        throw new DiscordApiError(`Discord is limiting how fast Cobblr can change this server and asked it to wait ${Math.ceil(after)} seconds`, 429, after);
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 200);
        const why = res.status === 403 ? "Discord refused: the Cobblr bot lacks the permission, or cannot see that channel" : res.status === 404 ? "Discord does not have that server or channel (or the bot is not in the server)" : `Discord answered ${res.status}`;
        throw new DiscordApiError(`${why}${text ? ` (${text})` : ""}`, res.status);
      }
      return (await res.json()) as T;
    } finally { if (waitingTimer) clearTimeout(waitingTimer); release(); }
  }
  const shape = (c: { id: string; type: number; name: string; parent_id?: string | null; position?: number; topic?: string | null }): DiscordChannel => ({ id: c.id, type: c.type, name: c.name, parent_id: c.parent_id ?? null, position: c.position ?? 0, topic: c.topic ?? null });
  return {
    subjectMarker: (serverId, subjectKey) => `Cobblr channel ${createHmac("sha256", o.token).update(JSON.stringify([serverId, subjectKey])).digest("hex")}`,
    guild: (g) => call<{ id: string; name: string }>("GET", `/guilds/${id(g)}`),
    channels: async (g) => (await call<Array<Parameters<typeof shape>[0]>>("GET", `/guilds/${id(g)}/channels`)).map(shape),
    createChannel: async (g, c) => shape(await call("POST", `/guilds/${id(g)}/channels`, { name: c.name, type: c.type, ...(c.topic ? { topic: c.topic } : {}), ...(c.parentId ? { parent_id: id(c.parentId) } : {}) })),
    editChannel: async (ch, c) => shape(await call("PATCH", `/channels/${id(ch)}`, { ...(c.name !== undefined ? { name: c.name } : {}), ...(c.parentId !== undefined ? { parent_id: c.parentId === null ? null : id(c.parentId) } : {}) })),
    postMessage: async (ch, m) => {
      if (m.photo && m.photo.length) {
        const form = new FormData();
        form.append("payload_json", JSON.stringify({ embeds: m.embeds }));
        form.append("files[0]", new Blob([new Uint8Array(m.photo)], { type: "image/jpeg" }), "frame.jpg");
        return call<{ id: string }>("POST", `/channels/${id(ch)}/messages`, undefined, form);
      }
      return call<{ id: string }>("POST", `/channels/${id(ch)}/messages`, { embeds: m.embeds });
    },
  };
}

/** The bot's client, or null when this server has no bot token. */
export function discordRest(): DiscordRest | null {
  const token = discordBotToken();
  return token ? createDiscordRest({ token }) : null;
}
