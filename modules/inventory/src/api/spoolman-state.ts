// What a Spoolman connection remembers about being read: when it was last
// tried and read, why it could not be, and whether its owner has been told.
// Kept in the connection's cached probe (setProbe), which announces no change,
// so a read a minute wakes nothing that watches connections.
import { platform } from "@cobblr/platform-contract";
import type { DeviceConnectionPublic } from "@cobblr/platform-contract";

export const UNREACHABLE_EVENT = "inventory.spoolman-unreachable";
export const BACKOFF_MAX_MS = 15 * 60_000;
export const TELL_AFTER_MS = 60 * 60_000;
const MINUTE = 60_000;

export interface SpoolmanReading {
  spools?: number;
  read_at?: string | null;
  tried_at?: string | null;
  down_since?: string | null;
  reason?: string | null;
  failures?: number;
  next_try_at?: string | null;
  told?: boolean;
}

export function readingOf(conn: Pick<DeviceConnectionPublic, "capabilities">): SpoolmanReading {
  return (conn.capabilities ?? {}) as SpoolmanReading;
}

/** Whether the last read worked and is minutes old, not the far side of a gap. */
export function readRecently(conn: Pick<DeviceConnectionPublic, "capabilities">, now: Date): boolean {
  const r = readingOf(conn);
  return !r.down_since && !!r.read_at && now.getTime() - Date.parse(r.read_at) < 5 * MINUTE;
}

export function authorityOf(conn: Pick<DeviceConnectionPublic, "config">): "spoolman" | "cobblr" {
  return conn.config.authority === "cobblr" ? "cobblr" : "spoolman";
}

/** The switch: what was chosen, else on where Spoolman counts. */
export function autoReadOn(conn: Pick<DeviceConnectionPublic, "config">): boolean {
  return typeof conn.config.auto_read === "boolean" ? conn.config.auto_read : authorityOf(conn) === "spoolman";
}

export function retryAfterMs(failures: number): number {
  return Math.min(BACKOFF_MAX_MS, MINUTE * 2 ** Math.max(0, failures - 1));
}

export function plainReason(err: unknown): string {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const text = `${e.name} ${e.message} ${e.cause?.code ?? ""} ${e.cause?.message ?? ""}`;
  if (/egress: blocked/i.test(text)) return "This Cobblr is not allowed to reach that address. A hosted Cobblr cannot reach a server on your own network.";
  if (/abort|timeout|ETIMEDOUT/i.test(text)) return "It did not answer in time.";
  const status = /responded (\d{3})/.exec(e.message)?.[1];
  if (status === "401" || status === "403") return `It refused the key (HTTP ${status}).`;
  if (status) return `It answered with an error (HTTP ${status}).`;
  if (/too large/i.test(text)) return "It sent more than Cobblr will read.";
  if (/not a list|JSON/i.test(text)) return "It answered, but not the way a Spoolman does.";
  return "Nothing answered at that address.";
}

/** Whoever connected it; a connection from before that was kept tells the
 *  kind's audience. */
async function tell(orgId: string, conn: DeviceConnectionPublic, message: string, key: string): Promise<boolean> {
  const connectedBy = typeof conn.config.connected_by === "string" ? conn.config.connected_by : null;
  const people = connectedBy ? [connectedBy] : await platform().notifications.audienceFor(orgId, UNREACHABLE_EVENT);
  for (const userId of people) {
    await platform().notifications.dispatch({
      orgId, userId, eventType: UNREACHABLE_EVENT, module: "inventory", message, idempotencyKey: `${key}:${userId}`,
      no_link_reason: "A Spoolman connection has no page of its own; it is managed from the Filament list.",
    });
  }
  return people.length > 0;
}

export async function noteRead(orgId: string, conn: DeviceConnectionPublic, spools: number, now: Date): Promise<void> {
  const before = readingOf(conn);
  const at = now.toISOString();
  await platform().devices.connections().setProbe(orgId, conn.id, { spools, read_at: at, tried_at: at }, "ok");
  if (before.told) {
    await tell(orgId, conn, `${conn.label} can be reached again. Its spool weights are current.`, `spoolman-back:${conn.id}:${before.down_since}`)
      .catch((err) => console.error("[inventory] could not say Spoolman is back:", (err as Error).message));
  }
}

export async function noteUnread(orgId: string, conn: DeviceConnectionPublic, err: unknown, now: Date): Promise<void> {
  const before = readingOf(conn);
  const failures = (before.failures ?? 0) + 1;
  const downSince = before.down_since ?? now.toISOString();
  const reason = plainReason(err);
  let told = before.told ?? false;
  if (!told && now.getTime() - Date.parse(downSince) >= TELL_AFTER_MS) {
    told = await tell(orgId, conn, `${conn.label} has not been reachable for an hour, so its spool weights may be old. ${reason}`, `spoolman-down:${conn.id}:${downSince}`)
      .catch((e) => { console.error("[inventory] could not say Spoolman is unreachable:", (e as Error).message); return false; });
  }
  await platform().devices.connections().setProbe(orgId, conn.id, {
    spools: before.spools,
    read_at: before.read_at ?? null,
    tried_at: now.toISOString(),
    down_since: downSince,
    reason,
    failures,
    next_try_at: new Date(now.getTime() + retryAfterMs(failures)).toISOString(),
    told,
  }, reason);
}
