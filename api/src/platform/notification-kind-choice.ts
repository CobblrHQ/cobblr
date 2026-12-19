// The light half of per-kind channels (#9949): what dispatch reads on every
// notification. It imports nothing beyond the meta database, so the dispatch
// path never loads the kind catalogue (which reaches the edge bridge bundle).
// The catalogue half, which names and checks kinds, is notification-kind-channels.ts.

import { meta } from "../db/meta.js";

/** The optional channels a kind can be limited to. */
export const KIND_CHANNELS = ["browser_push", "discord_dm"] as const;
export type KindChannel = (typeof KIND_CHANNELS)[number];

/** In words, for the screen and for the assistant. */
export const KIND_CHANNEL_WORDS: Record<KindChannel, string> = {
  browser_push: "Phone and computer notifications",
  discord_dm: "Discord message",
};

export const isKindChannel = (c: unknown): c is KindChannel => typeof c === "string" && (KIND_CHANNELS as readonly string[]).includes(c);

export interface KindChoice {
  event_type: string;
  channels: KindChannel[];
}

/** The choice that applies to `eventType`, from a person's rows: the exact kind
 *  first, then the longest family covering it; null when they chose nothing.
 *  PURE over the rows. */
export function choiceFor(rows: ReadonlyArray<KindChoice>, eventType: string): KindChannel[] | null {
  const exact = rows.find((r) => r.event_type === eventType);
  if (exact) return exact.channels;
  let best: KindChoice | null = null;
  for (const r of rows) {
    if (!r.event_type.endsWith(".*")) continue;
    if (!eventType.startsWith(r.event_type.slice(0, -1))) continue;
    if (!best || r.event_type.length > best.event_type.length) best = r;
  }
  return best ? best.channels : null;
}

export async function listKindChoices(userId: string): Promise<KindChoice[]> {
  const rows = await meta.selectFrom("notification_kind_channels").select(["event_type", "channels"]).where("user_id", "=", userId).orderBy("event_type").execute();
  return rows.map((r) => ({ event_type: r.event_type, channels: r.channels.filter(isKindChannel) }));
}

export async function kindChoiceFor(userId: string, eventType: string): Promise<KindChannel[] | null> {
  const rows = await meta
    .selectFrom("notification_kind_channels")
    .select(["event_type", "channels"])
    .where("user_id", "=", userId)
    .where((eb) => eb.or([eb("event_type", "=", eventType), eb("event_type", "like", "%.*")]))
    .execute();
  return choiceFor(rows.map((r) => ({ event_type: r.event_type, channels: r.channels.filter(isKindChannel) })), eventType);
}

/** Set one person's channels for a kind, or with `null` clear it back to the
 *  defaults. Returns what it was, for an undo. */
export async function setKindChoice(userId: string, eventType: string, channels: readonly KindChannel[] | null): Promise<KindChannel[] | null> {
  const before = (await listKindChoices(userId)).find((r) => r.event_type === eventType)?.channels ?? null;
  if (channels === null) {
    await meta.deleteFrom("notification_kind_channels").where("user_id", "=", userId).where("event_type", "=", eventType).execute();
  } else {
    const unique = [...new Set(channels)];
    await meta
      .insertInto("notification_kind_channels")
      .values({ user_id: userId, event_type: eventType, channels: unique })
      .onConflict((oc) => oc.columns(["user_id", "event_type"]).doUpdateSet({ channels: unique, updated_at: new Date() }))
      .execute();
  }
  return before;
}

/** What dispatch does with a person's choice, over the channels it already
 *  picked. `can` says which of the optional channels the person could receive
 *  on right now. PURE. */
export function applyKindChoice<T extends { channel: string; config: unknown }>(
  effective: readonly T[],
  choice: readonly KindChannel[] | null,
  can: Record<KindChannel, boolean>,
): Array<T | { channel: KindChannel; config: null }> {
  if (!choice) return [...effective];
  const kept = effective.filter((e) => !isKindChannel(e.channel) || choice.includes(e.channel));
  const added = choice.filter((c) => can[c] && !kept.some((e) => e.channel === c)).map((c) => ({ channel: c, config: null }) as { channel: KindChannel; config: null });
  return [...kept, ...added];
}

