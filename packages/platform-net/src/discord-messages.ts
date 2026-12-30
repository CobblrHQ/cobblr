// EGRESS-FILE: vendor-fixed - messages stay on Discord's REST API.
import { readFileSync } from "node:fs";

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

export type DiscordMessage = { id: string; channel_id: string; content?: string; components?: unknown[]; embeds?: unknown[]; flags?: number };
export class DiscordMessageError extends Error {
  readonly status: number;
  readonly retryAfterSec: number;
  constructor(status: number, retryAfterSec = 0) {
    super(`Discord message request failed (${status})`);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}
export async function discordMessageCall(
  path: string, method: "GET" | "POST" | "PATCH", body?: unknown,
  doFetch: typeof fetch = fetch,
): Promise<DiscordMessage> {
  if (!/^\/(?:channels\/\d{5,25}\/messages(?:\/\d{5,25})?|users\/@me\/channels)$/.test(path)) throw new Error("Invalid Discord message path");
  const token = discordBotToken();
  if (!token) throw new Error("Discord bot token is not configured");
  const res = await doFetch(`https://discord.com/api/v10${path}`, {
    method, headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({})) as { retry_after?: number };
    const seconds = Number(res.headers.get("retry-after") ?? data.retry_after ?? 1);
    throw new DiscordMessageError(res.status, Number.isFinite(seconds) ? Math.max(1, seconds) : 1);
  }
  return await res.json() as DiscordMessage;
}
