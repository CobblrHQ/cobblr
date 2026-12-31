import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

export const WATCHER_SILENCE_MS = 10 * 60_000;
export const WATCHER_BODY_BYTES = 32 * 1024;
export const WATCHER_BATCH_COUNT = 20;
export const outsideKinds = ["clear", "not_clear", "cant_tell", "moved", "failing", "look", "trouble", "ok"] as const;
export type OutsideKind = typeof outsideKinds[number];

const sentence = z.string().trim().min(1).max(280).refine((s) => !/[\r\n\u0000-\u001f\u007f]/u.test(s), "Use one plain sentence without control characters");
const eventSchema = z.object({
  id: z.string().min(1).max(128),
  printer: z.object({ id: z.string().min(1).max(128), name: z.string().trim().min(1).max(160) }).strict(),
  kind: z.enum(outsideKinds),
  taken_at: z.string().datetime({ offset: true }),
  say: sentence,
  score: z.number().finite().min(0).max(1).optional(),
}).strict();
export type OutsideEvent = z.infer<typeof eventSchema>;

export function parseOutsideEvents(body: unknown, now = new Date()): OutsideEvent[] {
  if (Buffer.byteLength(JSON.stringify(body) ?? "", "utf8") > WATCHER_BODY_BYTES) throw new Error("Watcher body exceeds 32768 bytes");
  const events = z.array(eventSchema).min(1).max(WATCHER_BATCH_COUNT).parse(Array.isArray(body) ? body : [body]);
  for (const event of events) {
    if (new Date(event.taken_at).getTime() > now.getTime() + 60_000) throw new Error("taken_at is more than one minute in the future");
  }
  return events;
}

export function hashOutsideKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function mintOutsideKey(): { key: string; hash: string } {
  const key = `cbw_${randomBytes(36).toString("base64url")}`;
  return { key, hash: hashOutsideKey(key) };
}

export function outsideChannel(kind: OutsideKind): "bed" | "print" | "health" {
  if (["clear", "not_clear", "cant_tell", "moved"].includes(kind)) return "bed";
  return kind === "trouble" ? "health" : "print";
}

export function outsideIsCurrent(event: OutsideEvent | null, now: Date, boundary: Date | null = null): boolean {
  if (!event) return false;
  const taken = new Date(event.taken_at).getTime();
  return taken <= now.getTime() && (!boundary || taken >= boundary.getTime());
}

export function outsideAutomaticHold(input: { bed: OutsideEvent | null; heard: (OutsideEvent & { received_at?: string }) | null; humanClearedAt: Date | null; boundary: Date | null; now: Date }): string | null {
  const { bed, heard, humanClearedAt, boundary, now } = input;
  if (!heard || now.getTime() - new Date(heard.received_at ?? heard.taken_at).getTime() >= WATCHER_SILENCE_MS || heard.kind === "trouble" || bed?.kind !== "not_clear" || !outsideIsCurrent(bed, now, boundary)) return null;
  if (humanClearedAt && humanClearedAt.getTime() >= new Date(bed.taken_at).getTime()) return null;
  return `Outside watcher: ${bed.say}`;
}

export function outsideMayAlarm(event: OutsideEvent, printing: boolean, startedAt: Date | null, now: Date): boolean {
  return event.kind === "failing" && printing && startedAt !== null && outsideIsCurrent(event, now, startedAt);
}

export function outsideAnswer(event: OutsideEvent | null, boundary: Date | null, now: Date): { source: "Outside watcher"; kind: OutsideKind; say: string; taken_at: string; score?: number } | null {
  if (!outsideIsCurrent(event, now, boundary) || !event) return null;
  return { source: "Outside watcher", kind: event.kind, say: event.say, taken_at: event.taken_at, ...(event.score === undefined ? {} : { score: event.score }) };
}
