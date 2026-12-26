import { discordChannelName } from "@cobblr/platform-contract/discord-server-channels";
export { discordChannelName } from "@cobblr/platform-contract/discord-server-channels";
// A linked Discord server and the channels Cobblr manages in it (#9912).
//
// The rules, in the order they matter:
//   1. Cobblr only changes a channel it created or one a person handed over
//      (`managed`). A hand-made channel is read and may be picked as a
//      destination; it is never renamed, moved, archived or posted to by a
//      rule's own creation.
//   2. Cobblr never deletes a channel. Archive moves one to an "Archived"
//      category and stops posting; the REST client has no delete to call.
//   3. A run that would pass one of Discord's caps (500 channels in a server,
//      50 in a category) stops BEFORE making any channel, and says why. It never
//      makes channels for some subjects and quietly skips the rest.
//   4. Every change is written to the workspace's history.
//
// Pure over a store and a DiscordRest, so the same code runs against the real
// database and Discord in production and an in-memory pair in tests.

import { DiscordApiError, MAX_CHANNELS_PER_CATEGORY, MAX_CHANNELS_PER_SERVER, type DiscordChannel, type DiscordRest } from "./rest.js";

export interface ServerRow {
  id: string;
  guild_id: string;
  name: string;
  archive_category_id: string | null;
}
export interface ChannelRow {
  id: string;
  server_id: string;
  discord_id: string;
  kind: "category" | "text" | "other";
  name: string;
  parent_id: string | null;
  position: number;
  managed: boolean;
  managed_by: "cobblr" | "handed" | null;
  owner_key: string | null;
  subject_key: string | null;
  archived_at: Date | null;
  gone_at: Date | null;
}

export interface DiscordStore {
  getServer(serverId: string): Promise<ServerRow | null>;
  setArchiveCategory(serverId: string, discordId: string): Promise<void>;
  markSynced(serverId: string, o: { error: string | null; name?: string }): Promise<void>;
  channels(serverId: string): Promise<ChannelRow[]>;
  channel(channelId: string): Promise<ChannelRow | null>;
  subjectChannel(serverId: string, ownerKey: string, subjectKey: string): Promise<ChannelRow | null>;
  insertChannel(row: Omit<ChannelRow, "id" | "gone_at" | "archived_at"> & { archived_at?: Date | null }): Promise<ChannelRow>;
  updateChannel(channelId: string, patch: Partial<Omit<ChannelRow, "id" | "server_id" | "discord_id">>): Promise<void>;
}

export interface HistoryEntry {
  action: string;
  channelId: string | null;
  diff: Record<string, unknown>;
}
export interface DiscordDeps {
  store: DiscordStore;
  rest: DiscordRest;
  log(entry: HistoryEntry): Promise<void>;
  now?(): Date;
}

export type Fail = { ok: false; code: "not_found" | "not_managed" | "cap_server" | "cap_category" | "rate_limited" | "discord_error" | "bad_name"; message: string; retryAfterSec?: number };
export type Done<T> = ({ ok: true } & T) | Fail;

const kindOf = (type: number): ChannelRow["kind"] => (type === 4 ? "category" : type === 0 ? "text" : "other");

/** `{{printer}}` / `{{family}}` / `{{tag}}` filled in, then written the way Discord wants. */
export function channelNameFromPattern(pattern: string, values: Record<string, string>): string {
  return discordChannelName((pattern || "{{printer}}").replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => values[k] ?? ""));
}

function failFrom(e: unknown): Fail {
  if (e instanceof DiscordApiError) {
    if (e.status === 429) return { ok: false, code: "rate_limited", message: e.message, retryAfterSec: e.retryAfterSec ?? 1 };
    return { ok: false, code: "discord_error", message: e.message };
  }
  return { ok: false, code: "discord_error", message: e instanceof Error ? e.message : "Discord did not answer" };
}

const live = (rows: ChannelRow[]) => rows.filter((c) => !c.gone_at);

/** `add` channels would be new to the server; `intoCategory` would land in the category (a channel moved there counts, though it is not new). */
function capProblem(rows: ChannelRow[], add: number, categoryId: string | null, intoCategory = add): Fail | null {
  const all = live(rows);
  if (all.length + add > MAX_CHANNELS_PER_SERVER) {
    return { ok: false, code: "cap_server", message: `Discord allows ${MAX_CHANNELS_PER_SERVER} channels in a server. This server has ${all.length} and ${add} more are needed, so none were made.` };
  }
  if (categoryId) {
    const inCat = all.filter((c) => c.parent_id === categoryId).length;
    if (inCat + intoCategory > MAX_CHANNELS_PER_CATEGORY) {
      const cat = all.find((c) => c.discord_id === categoryId);
      return { ok: false, code: "cap_category", message: `Discord allows ${MAX_CHANNELS_PER_CATEGORY} channels in a category. ${cat ? `"${cat.name}"` : "That category"} has ${inCat} and ${intoCategory} more are needed, so none were made.` };
    }
  }
  return null;
}

/** Read the server's categories and channels from Discord into Cobblr's picture
 *  of them. A channel seen before keeps whether it is managed; one that is no
 *  longer in Discord is marked gone, never removed. */
export async function syncServer(d: DiscordDeps, serverId: string): Promise<Done<{ channels: number }>> {
  const server = await d.store.getServer(serverId);
  if (!server) return { ok: false, code: "not_found", message: "That server is not linked to this workspace." };
  let remote: DiscordChannel[];
  try {
    const [guild, list] = await Promise.all([d.rest.guild(server.guild_id), d.rest.channels(server.guild_id)]);
    remote = list;
    await d.store.markSynced(serverId, { error: null, name: guild.name });
  } catch (e) {
    const f = failFrom(e);
    await d.store.markSynced(serverId, { error: f.message });
    return f;
  }
  const known = new Map((await d.store.channels(serverId)).map((c) => [c.discord_id, c]));
  const seen = new Set<string>();
  for (const r of remote) {
    seen.add(r.id);
    const have = known.get(r.id);
    if (have) {
      await d.store.updateChannel(have.id, { name: r.name, parent_id: r.parent_id, position: r.position, kind: kindOf(r.type), gone_at: null });
    } else {
      await d.store.insertChannel({ server_id: serverId, discord_id: r.id, kind: kindOf(r.type), name: r.name, parent_id: r.parent_id, position: r.position, managed: false, managed_by: null, owner_key: null, subject_key: null });
    }
  }
  const now = d.now?.() ?? new Date();
  for (const c of known.values()) if (!seen.has(c.discord_id) && !c.gone_at) await d.store.updateChannel(c.id, { gone_at: now });
  return { ok: true, channels: remote.length };
}

async function adopt(d: DiscordDeps, serverId: string, made: DiscordChannel, extra: { owner_key?: string | null; subject_key?: string | null } = {}): Promise<ChannelRow> {
  return d.store.insertChannel({
    server_id: serverId, discord_id: made.id, kind: kindOf(made.type), name: made.name, parent_id: made.parent_id, position: made.position,
    managed: true, managed_by: "cobblr", owner_key: extra.owner_key ?? null, subject_key: extra.subject_key ?? null,
  });
}

export async function createCategory(d: DiscordDeps, serverId: string, name: string): Promise<Done<{ channel: ChannelRow }>> {
  const server = await d.store.getServer(serverId);
  if (!server) return { ok: false, code: "not_found", message: "That server is not linked to this workspace." };
  const clean = name.trim().slice(0, 100);
  if (!clean) return { ok: false, code: "bad_name", message: "A category needs a name." };
  const synced = await syncServer(d, serverId);
  if (!synced.ok) return synced;
  const cap = capProblem(await d.store.channels(serverId), 1, null);
  if (cap) return cap;
  try {
    const made = await d.rest.createChannel(server.guild_id, { name: clean, type: 4 });
    const channel = await adopt(d, serverId, made);
    await d.log({ action: "discord-category_created", channelId: channel.id, diff: { server: server.name, name: made.name } });
    return { ok: true, channel };
  } catch (e) {
    return failFrom(e);
  }
}

export async function createChannel(d: DiscordDeps, serverId: string, o: { name: string; categoryId?: string | null; ownerKey?: string; subjectKey?: string; topic?: string }): Promise<Done<{ channel: ChannelRow }>> {
  const server = await d.store.getServer(serverId);
  if (!server) return { ok: false, code: "not_found", message: "That server is not linked to this workspace." };
  const name = discordChannelName(o.name);
  const synced = await syncServer(d, serverId);
  if (!synced.ok) return synced;
  const rows = await d.store.channels(serverId);
  if (o.categoryId && !live(rows).some((c) => c.discord_id === o.categoryId && c.kind === "category")) return { ok: false, code: "not_found", message: "That category is not in this server." };
  const cap = capProblem(rows, 1, o.categoryId ?? null);
  if (cap) return cap;
  try {
    const made = await d.rest.createChannel(server.guild_id, { name, type: 0, parentId: o.categoryId ?? null, ...(o.topic ? { topic: o.topic } : {}) });
    const channel = await adopt(d, serverId, made, { owner_key: o.ownerKey ?? null, subject_key: o.subjectKey ?? null });
    await d.log({ action: "discord-channel_created", channelId: channel.id, diff: { server: server.name, name: made.name, category: made.parent_id } });
    return { ok: true, channel };
  } catch (e) {
    return failFrom(e);
  }
}

async function managedChannel(d: DiscordDeps, channelId: string): Promise<{ ok: true; row: ChannelRow; server: ServerRow } | Fail> {
  const row = await d.store.channel(channelId);
  const server = row ? await d.store.getServer(row.server_id) : null;
  if (!row || !server) return { ok: false, code: "not_found", message: "That channel is not in a server linked to this workspace." };
  if (!row.managed) return { ok: false, code: "not_managed", message: `"${row.name}" is not managed by Cobblr, so Cobblr will not change it. Hand it over in Setup first, or change it in Discord.` };
  return { ok: true, row, server };
}

export async function renameChannel(d: DiscordDeps, channelId: string, name: string): Promise<Done<{ channel: ChannelRow; previous: string }>> {
  const m = await managedChannel(d, channelId);
  if (!m.ok) return m;
  const next = m.row.kind === "category" ? name.trim().slice(0, 100) : discordChannelName(name);
  if (!next) return { ok: false, code: "bad_name", message: "A channel needs a name." };
  if (next === m.row.name) return { ok: true, channel: m.row, previous: m.row.name };
  try {
    await d.rest.editChannel(m.row.discord_id, { name: next });
  } catch (e) {
    return failFrom(e);
  }
  await d.store.updateChannel(m.row.id, { name: next });
  await d.log({ action: "discord-channel_renamed", channelId: m.row.id, diff: { server: m.server.name, from: m.row.name, to: next } });
  return { ok: true, channel: { ...m.row, name: next }, previous: m.row.name };
}

export async function moveChannel(d: DiscordDeps, channelId: string, categoryId: string | null): Promise<Done<{ channel: ChannelRow; previous: string | null }>> {
  const m = await managedChannel(d, channelId);
  if (!m.ok) return m;
  if (m.row.kind !== "text") return { ok: false, code: "not_found", message: "Only a text channel moves between categories." };
  const synced = await syncServer(d, m.row.server_id);
  if (!synced.ok) return synced;
  const rows = await d.store.channels(m.row.server_id);
  if (categoryId && !live(rows).some((c) => c.discord_id === categoryId && c.kind === "category")) return { ok: false, code: "not_found", message: "That category is not in this server." };
  if (categoryId !== m.row.parent_id) {
    const cap = categoryId ? capProblem(rows, 0, categoryId, 1) : null;
    if (cap) return cap;
  }
  try {
    await d.rest.editChannel(m.row.discord_id, { parentId: categoryId });
  } catch (e) {
    return failFrom(e);
  }
  await d.store.updateChannel(m.row.id, { parent_id: categoryId });
  await d.log({ action: "discord-channel_moved", channelId: m.row.id, diff: { server: m.server.name, name: m.row.name, from: m.row.parent_id, to: categoryId } });
  return { ok: true, channel: { ...m.row, parent_id: categoryId }, previous: m.row.parent_id };
}

const ARCHIVE_NAME = "Archived";

/** Move a managed channel to the server's "Archived" category and stop posting
 *  to it. Nothing is deleted; the channel and its history stay in Discord. */
export async function archiveChannel(d: DiscordDeps, channelId: string): Promise<Done<{ channel: ChannelRow; previousParent: string | null }>> {
  const m = await managedChannel(d, channelId);
  if (!m.ok) return m;
  if (m.row.archived_at) return { ok: true, channel: m.row, previousParent: m.row.parent_id };
  const synced = await syncServer(d, m.row.server_id);
  if (!synced.ok) return synced;
  let rows = await d.store.channels(m.row.server_id);
  let archive = live(rows).find((c) => c.kind === "category" && c.discord_id === m.server.archive_category_id) ?? live(rows).find((c) => c.kind === "category" && c.managed && c.name === ARCHIVE_NAME);
  if (!archive) {
    const made = await createCategory(d, m.row.server_id, ARCHIVE_NAME);
    if (!made.ok) return made;
    archive = made.channel;
    rows = await d.store.channels(m.row.server_id);
  }
  if (m.server.archive_category_id !== archive.discord_id) await d.store.setArchiveCategory(m.row.server_id, archive.discord_id);
  const cap = capProblem(rows, 0, archive.discord_id, 1);
  if (cap) return { ...cap, message: cap.message.replace("none were made", "nothing was archived") };
  try {
    await d.rest.editChannel(m.row.discord_id, { parentId: archive.discord_id });
  } catch (e) {
    return failFrom(e);
  }
  const at = d.now?.() ?? new Date();
  await d.store.updateChannel(m.row.id, { parent_id: archive.discord_id, archived_at: at });
  await d.log({ action: "discord-channel_archived", channelId: m.row.id, diff: { server: m.server.name, name: m.row.name, from: m.row.parent_id } });
  return { ok: true, channel: { ...m.row, parent_id: archive.discord_id, archived_at: at }, previousParent: m.row.parent_id };
}

/** Put an archived channel back where it was (the Undo of archive). */
export async function unarchiveChannel(d: DiscordDeps, channelId: string, categoryId: string | null): Promise<Done<{ channel: ChannelRow }>> {
  const m = await managedChannel(d, channelId);
  if (!m.ok) return m;
  const moved = await moveChannel(d, channelId, categoryId);
  if (!moved.ok) return moved;
  await d.store.updateChannel(m.row.id, { archived_at: null });
  return { ok: true, channel: { ...moved.channel, archived_at: null } };
}

/** A person hands a channel they made in Discord over to Cobblr, or takes it back. */
export async function setHandedOver(d: DiscordDeps, channelId: string, handed: boolean): Promise<Done<{ channel: ChannelRow }>> {
  const row = await d.store.channel(channelId);
  const server = row ? await d.store.getServer(row.server_id) : null;
  if (!row || !server) return { ok: false, code: "not_found", message: "That channel is not in a server linked to this workspace." };
  if (row.managed_by === "cobblr") return { ok: false, code: "not_managed", message: `Cobblr made "${row.name}" and keeps managing it. It cannot be handed back.` };
  if (row.managed === handed) return { ok: true, channel: row };
  await d.store.updateChannel(row.id, handed ? { managed: true, managed_by: "handed" } : { managed: false, managed_by: null });
  await d.log({ action: handed ? "discord-channel_handed_over" : "discord-channel_handed_back", channelId: row.id, diff: { server: server.name, name: row.name } });
  return { ok: true, channel: { ...row, managed: handed, managed_by: handed ? "handed" : null } };
}

export interface Subject {
  key: string;
  name: string;
}
export interface SubjectPlan {
  ownerKey: string;
  categoryId: string;
  subjects: Subject[];
  /** Pattern for the channel name, e.g. "{{printer}}". */
  pattern?: string;
  values?: (s: Subject) => Record<string, string>;
}

const nameOf = (p: SubjectPlan, s: Subject) => channelNameFromPattern(p.pattern ?? "{{printer}}", { printer: s.name, family: s.name, tag: s.name, ...(p.values?.(s) ?? {}) });

/** One channel per subject (a printer, a family, a tag) inside a category, made
 *  once and found again by the subject's key. Decides everything before it makes
 *  anything: if the whole set would pass a Discord cap, it makes none and says
 *  how many were needed. Returns where each subject's channel is. */
export async function ensureSubjectChannels(d: DiscordDeps, serverId: string, plan: SubjectPlan): Promise<Done<{ channels: Record<string, ChannelRow>; created: number; pending: string[] }>> {
  const synced = await syncServer(d, serverId);
  if (!synced.ok) return synced;
  const rows = await d.store.channels(serverId);
  if (!live(rows).some((c) => c.discord_id === plan.categoryId && c.kind === "category")) return { ok: false, code: "not_found", message: "The category for these channels is not in this server any more." };
  const found: Record<string, ChannelRow> = {};
  const missing: Subject[] = [];
  const server = await d.store.getServer(serverId);
  if (!server) return { ok: false, code: "not_found", message: "That server is no longer linked." };
  let remote: DiscordChannel[];
  try { remote = await d.rest.channels(server.guild_id); } catch (error) { return failFrom(error); }
  const marker = (s: Subject) => d.rest.subjectMarker?.(serverId, s.key);
  for (const s of plan.subjects) {
    let have = await d.store.subjectChannel(serverId, plan.ownerKey, s.key);
    have ??= rows.find((row) => row.managed && row.subject_key === s.key && !row.gone_at) ?? null;
    if (!have || have.gone_at) {
      const recovered = remote.find((channel) => channel.type === 0 && !!marker(s) && channel.topic === marker(s));
      const local = recovered && rows.find((row) => row.discord_id === recovered.id);
      if (local && !local.managed) {
        await d.store.updateChannel(local.id, { managed: true, managed_by: "cobblr", owner_key: plan.ownerKey, subject_key: s.key });
        have = { ...local, managed: true, managed_by: "cobblr", owner_key: plan.ownerKey, subject_key: s.key };
      }
    }
    if (have && !have.gone_at) found[s.key] = have;
    else missing.push(s);
  }
  const reopen = Object.values(found).filter((c) => c.archived_at).length;
  const cap = capProblem(rows, missing.length, plan.categoryId, missing.length + reopen);
  if (cap) return cap;
  const created: string[] = [];
  for (const s of plan.subjects) {
    const have = found[s.key];
    if (have?.archived_at) {
      const back = await unarchiveChannel(d, have.id, plan.categoryId);
      if (!back.ok) return back;
      found[s.key] = back.channel;
    }
  }
  const taken = new Set(live(rows).filter((c) => c.parent_id === plan.categoryId).map((c) => c.name));
  for (const s of missing) {
    let name = nameOf(plan, s);
    let n = 2;
    const base = name;
    while (taken.has(name)) name = `${base.slice(0, 96)}-${n++}`;
    const made = await createChannel(d, serverId, { name, categoryId: plan.categoryId, ownerKey: plan.ownerKey, subjectKey: s.key, topic: marker(s) });
    if (!made.ok) {
      const left = missing.filter((m) => !found[m.key]).map((m) => m.name);
      return made.code === "rate_limited" ? { ...made, message: `${made.message}. ${created.length} channel${created.length === 1 ? " was" : "s were"} made; still to make: ${left.join(", ")}. They are made the next time the rule runs.` } : made;
    }
    taken.add(made.channel.name);
    found[s.key] = made.channel;
    created.push(s.key);
  }
  return { ok: true, channels: found, created: created.length, pending: [] };
}

/** Rename the channel a subject has to follow the subject's new name. A subject
 *  with no channel yet is not an error: its channel is made when it first needs one. */
export async function renameSubjectChannel(d: DiscordDeps, serverId: string, o: { ownerKey: string; subjectKey: string; subject: Subject; pattern?: string }): Promise<Done<{ renamed: boolean }>> {
  const row = await d.store.subjectChannel(serverId, o.ownerKey, o.subjectKey);
  if (!row || row.gone_at) return { ok: true, renamed: false };
  const want = channelNameFromPattern(o.pattern ?? "{{printer}}", { printer: o.subject.name, family: o.subject.name, tag: o.subject.name });
  if (row.name === want) return { ok: true, renamed: false };
  const done = await renameChannel(d, row.id, want);
  return done.ok ? { ok: true, renamed: true } : done;
}

export async function archiveSubjectChannel(d: DiscordDeps, serverId: string, o: { ownerKey: string; subjectKey: string }): Promise<Done<{ archived: boolean }>> {
  const row = await d.store.subjectChannel(serverId, o.ownerKey, o.subjectKey);
  if (!row || row.gone_at || row.archived_at) return { ok: true, archived: false };
  const done = await archiveChannel(d, row.id);
  return done.ok ? { ok: true, archived: true } : done;
}

/** Post an embed to a channel Cobblr manages. An archived or vanished channel
 *  gets nothing: archiving stops the posting. */
export async function postToChannel(d: DiscordDeps, channelId: string, message: { embeds: unknown[]; photo?: Buffer | null }): Promise<Done<{ posted: boolean }>> {
  const row = await d.store.channel(channelId);
  if (!row) return { ok: false, code: "not_found", message: "That channel is not in a server linked to this workspace." };
  if (row.archived_at || row.gone_at) return { ok: true, posted: false };
  try {
    await d.rest.postMessage(row.discord_id, message);
    return { ok: true, posted: true };
  } catch (e) {
    return failFrom(e);
  }
}
