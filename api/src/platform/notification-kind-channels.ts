// Which of a person's own channels one kind of notification uses.
//
// Channels were chosen per priority: a high event went to the bell, to the
// phone (push) and, for someone with Discord connected, to Discord. A person
// who wanted assistant print starts on the phone and nowhere else had no way to
// say so (#9949). This is that way: per kind (or per family of kinds, written
// "platform.assistant.*"), the optional channels it uses besides the bell.
//
//   - No choice: the defaults decide, exactly as before.
//   - A choice is the whole answer for that kind: a listed channel is added
//     when the person can receive on it (a device is subscribed, Discord is
//     verified), an optional channel not listed is dropped. The bell keeps the
//     notification either way; a webhook or Slack binding the workspace made
//     for everyone is not the person's own channel and is left alone.
//   - The exact kind beats its family, the longer family beats a shorter one.
//   - Only ever their own: the settings page, or platform:set-notification-delivery run for them (undoable,
//     #10065). An assistant asking for the owner still goes through approval (assistant-setting-requests.ts).

import { notificationKindsFor, notificationLabel, KERNEL_NOTIFICATION_KINDS } from "./notification-kinds.js";
import { listEntries } from "../modules/registry.js";
import { KIND_CHANNELS, KIND_CHANNEL_WORDS, listKindChoices, type KindChannel } from "./notification-kind-choice.js";

export * from "./notification-kind-choice.js";

/** Every kind some part of this server names. */
function knownKinds(): string[] {
  const kinds = new Set<string>(KERNEL_NOTIFICATION_KINDS.map((k) => k.eventType));
  for (const e of listEntries()) for (const k of e.manifest.exposes.notifications) kinds.add(k.eventType);
  return [...kinds];
}

/** A kind a person may set channels for: a named kind, or a family ("a.b.*")
 *  that covers at least one. Anything else is a typo that would never match. */
export function isKnownKindPattern(pattern: string): boolean {
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1);
    return prefix.length > 1 && knownKinds().some((k) => k.startsWith(prefix));
  }
  return notificationLabel(pattern) !== null || knownKinds().includes(pattern);
}

/** What a pattern is called, for a person. */
export function kindPatternLabel(pattern: string): string {
  if (!pattern.endsWith(".*")) return notificationLabel(pattern) ?? pattern;
  const prefix = pattern.slice(0, -1);
  const names = knownKinds().filter((k) => k.startsWith(prefix)).map((k) => notificationLabel(k) ?? k);
  return `Every kind starting ${prefix}* (${names.slice(0, 3).join(", ")}${names.length > 3 ? ", and more" : ""})`;
}

/** The sentence for a choice: "Assistant started a print: the bell, phone and computer notifications". */
export function choiceSentence(eventType: string, channels: readonly KindChannel[]): string {
  const how = ["the bell", ...channels.map((c) => KIND_CHANNEL_WORDS[c].toLowerCase())];
  return `${kindPatternLabel(eventType)}: ${how.join(", ")} only`;
}

export interface KindChannelsView {
  /** The optional channels a kind can be limited to, in words. */
  channels: Array<{ id: KindChannel; label: string }>;
  /** Every kind, grouped as a picker lists them, with the person's own choice
   *  (null: the defaults decide). A choice for a family is under `families`. */
  kinds: Array<{ event_type: string; label: string; description: string | null; group: string; channels: KindChannel[] | null }>;
  families: Array<{ event_type: string; label: string; channels: KindChannel[] }>;
}

/** What a person sees, and what the assistant reads, of their own per-kind choices. */
export async function kindChannelsView(userId: string): Promise<KindChannelsView> {
  const rows = await listKindChoices(userId);
  const own = new Map(rows.map((r) => [r.event_type, r.channels]));
  const all = new Set(listEntries().map((e) => e.manifest.name));
  return {
    channels: KIND_CHANNELS.map((id) => ({ id, label: KIND_CHANNEL_WORDS[id] })),
    kinds: notificationKindsFor(all, "channels").map((k) => ({ event_type: k.event_type, label: k.label, description: k.description, group: k.group, channels: own.get(k.event_type) ?? null })),
    families: rows.filter((r) => r.event_type.endsWith(".*")).map((r) => ({ event_type: r.event_type, label: kindPatternLabel(r.event_type), channels: r.channels })),
  };
}
