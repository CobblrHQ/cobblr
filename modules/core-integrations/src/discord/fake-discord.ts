// A fake Discord for tests: the REST surface the client uses, held in memory,
// with Discord's own caps and a rate limit it can be told to hit. Tests never
// reach the real Discord API.

import { createDiscordRest, MAX_CHANNELS_PER_CATEGORY, MAX_CHANNELS_PER_SERVER, type DiscordRest } from "./rest.js";
import type { ChannelRow, DiscordDeps, DiscordStore, HistoryEntry, ServerRow } from "./servers.js";

export interface FakeChannel {
  id: string;
  type: number;
  name: string;
  parent_id: string | null;
  position: number;
  topic?: string | null;
}
export interface FakeGuild {
  id: string;
  name: string;
  channels: FakeChannel[];
}
export interface FakeCall {
  method: string;
  path: string;
  body: unknown;
}

let fakeTokenNumber = 0;
export class FakeDiscord {
  messageChannels = new Set<string>();
  messages = new Map<string, { id: string; channel_id: string; content?: string; components?: unknown[]; embeds?: unknown[] }>();
  messageStatus: number | null = null;
  messagePatchStatus: number | null = null;
  private readonly token = `test-token-${++fakeTokenNumber}`;
  guilds = new Map<string, FakeGuild>();
  calls: FakeCall[] = [];
  /** Answer 429 to the Nth channel create (1-based) and every one after it. */
  rateLimitFromCreate: number | null = null;
  refuseChannelName: string | null = null;
  private creates = 0;
  private next = 100_000_000_000_000_000n;

  addGuild(id: string, name: string): FakeGuild {
    const g = { id, name, channels: [] };
    this.guilds.set(id, g);
    return g;
  }
  seed(guildId: string, c: { type: number; name: string; parent_id?: string | null }): FakeChannel {
    const ch = { id: String(this.next++), type: c.type, name: c.name, parent_id: c.parent_id ?? null, position: this.guilds.get(guildId)!.channels.length };
    this.guilds.get(guildId)!.channels.push(ch);
    return ch;
  }
  fill(guildId: string, n: number, parent: string | null = null): void {
    for (let i = 0; i < n; i++) this.seed(guildId, { type: 0, name: `filler-${i}`, parent_id: parent });
  }

  readonly fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    if (u.origin !== "https://discord.com") throw new Error(`the fake Discord was asked for ${u.origin}`);
    const path = u.pathname.replace("/api/v10", "");
    const method = String(init.method ?? "GET");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    this.calls.push({ method, path, body });
    const json = (status: number, v: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...headers } });
    if (method === "DELETE") return json(405, { message: "Cobblr never deletes" });
    const webhookMatch = /^\/api\/webhooks\/(\d+)\/[^/]+\/messages\/(\d+)$/.exec(path);
    if (webhookMatch) {
      if (this.messageStatus) return json(this.messageStatus, { retry_after: 90 });
      const message = this.messages.get(webhookMatch[2]!);
      if (!message) return json(404, {});
      if (method === "PATCH") Object.assign(message, body);
      return json(200, message);
    }
    const messageMatch = /^\/channels\/(\d+)\/messages(?:\/(\d+))?$/.exec(path);
    if (messageMatch && method === "PATCH" && this.messagePatchStatus) return json(this.messagePatchStatus, { retry_after: 90 });
    if (messageMatch && this.messageStatus) return json(this.messageStatus, { retry_after: 90 });
    if (messageMatch?.[2]) {
      const message = this.messages.get(messageMatch[2]);
      if (!message || message.channel_id !== messageMatch[1]) return json(404, {});
      if (method === "PATCH") Object.assign(message, body);
      return json(200, message);
    }
    if (messageMatch && method === "POST") {
      if (!this.messageChannels.has(messageMatch[1]!) && ![...this.guilds.values()].some((g) => g.channels.some((c) => c.id === messageMatch[1]))) return json(404, {});
      const message = { ...body, id: String(this.next++), channel_id: messageMatch[1]! };
      this.messages.set(message.id, message);
      return json(200, message);
    }
    if (path === "/users/@me/channels" && method === "POST") {
      this.messageChannels.add("100000000000000001");
      return json(200, { id: "100000000000000001" });
    }
    let m = /^\/guilds\/(\d+)$/.exec(path);
    if (m && method === "GET") {
      const g = this.guilds.get(m[1]!);
      return g ? json(200, { id: g.id, name: g.name }) : json(404, {});
    }
    m = /^\/guilds\/(\d+)\/channels$/.exec(path);
    if (m) {
      const g = this.guilds.get(m[1]!);
      if (!g) return json(404, {});
      if (method === "GET") return json(200, g.channels);
      if (method === "POST") {
        this.creates++;
        if (body?.name === this.refuseChannelName) return json(403, { message: "Channel refused" });
        if (this.rateLimitFromCreate !== null && this.creates >= this.rateLimitFromCreate) return json(429, { retry_after: 7 }, { "retry-after": "7" });
        if (g.channels.length >= MAX_CHANNELS_PER_SERVER) return json(400, { message: "Maximum number of server channels reached (500)" });
        const parent = (body?.parent_id as string | undefined) ?? null;
        if (parent && g.channels.filter((c) => c.parent_id === parent).length >= MAX_CHANNELS_PER_CATEGORY) return json(400, { message: "Maximum number of channels in category reached (50)" });
        const ch = this.seed(g.id, { type: Number(body?.type ?? 0), name: String(body?.name), parent_id: parent });
        ch.topic = typeof body?.topic === "string" ? body.topic : null;
        return json(201, ch);
      }
    }
    m = /^\/channels\/(\d+)$/.exec(path);
    if (m && method === "PATCH") {
      for (const g of this.guilds.values()) {
        const ch = g.channels.find((c) => c.id === m![1]);
        if (!ch) continue;
        if (body && "name" in body) ch.name = String(body.name);
        if (body && "parent_id" in body) ch.parent_id = (body.parent_id as string | null) ?? null;
        return json(200, ch);
      }
      return json(404, {});
    }
    return json(404, { message: `the fake Discord has no ${method} ${path}` });
  };

  rest(): DiscordRest {
    return createDiscordRest({ token: this.token, fetchImpl: this.fetchImpl });
  }
  messagesTo(channelId: string): FakeCall[] {
    return this.calls.filter((c) => c.method === "POST" && c.path === `/channels/${channelId}/messages`);
  }
  writes(): FakeCall[] {
    return this.calls.filter((c) => c.method !== "GET");
  }
}

/** An in-memory DiscordStore, the shape of the workspace's two tables. */
export class MemoryStore implements DiscordStore {
  servers = new Map<string, ServerRow>();
  rows = new Map<string, ChannelRow>();
  private n = 0;
  constructor(readonly orgId: string) {}
  addServer(guildId: string, name: string): ServerRow {
    const s: ServerRow = { id: `srv-${this.orgId}-${++this.n}`, guild_id: guildId, name, archive_category_id: null };
    this.servers.set(s.id, s);
    return s;
  }
  async getServer(id: string) {
    return this.servers.get(id) ?? null;
  }
  async setArchiveCategory(id: string, discordId: string) {
    this.servers.get(id)!.archive_category_id = discordId;
  }
  async markSynced(id: string, o: { error: string | null; name?: string }) {
    if (o.name) this.servers.get(id)!.name = o.name;
  }
  async channels(serverId: string) {
    return [...this.rows.values()].filter((r) => r.server_id === serverId);
  }
  async channel(id: string) {
    return this.rows.get(id) ?? null;
  }
  async subjectChannel(serverId: string, owner: string, subject: string) {
    return [...this.rows.values()].find((r) => r.server_id === serverId && r.owner_key === owner && r.subject_key === subject) ?? null;
  }
  async insertChannel(row: Parameters<DiscordStore["insertChannel"]>[0]) {
    const r: ChannelRow = { archived_at: null, ...row, id: `ch-${this.orgId}-${++this.n}`, gone_at: null };
    this.rows.set(r.id, r);
    return r;
  }
  async updateChannel(id: string, patch: Partial<ChannelRow>) {
    Object.assign(this.rows.get(id)!, patch);
  }
}

export function fakeDeps(discord: FakeDiscord, store: MemoryStore): DiscordDeps & { history: HistoryEntry[] } {
  const history: HistoryEntry[] = [];
  return { store, rest: discord.rest(), log: async (e) => void history.push(e), history };
}
