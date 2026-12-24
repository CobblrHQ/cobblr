// Whether a Bambu whose address is unknown is worth asking its owner about. One that is off reports nothing, and
// its address comes by itself when it is next on. In contact is what the farm card calls it: a fresh report.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { TTL_MS as FRESH_MS } from "../bambu/bambu-status-store.js";

const GRACE_MS = 15 * 60_000;
const contact = new Map<string, { since: number; seen: number }>();
const scanned = new Map<string, number>();
const keyOf = (connection: string, device: string) => `${connection}:${device}`;

export function noteAddressScan(connection: string, devices: string[], now: Date): void {
  for (const device of devices) scanned.set(keyOf(connection, device), now.getTime());
}

export function printerInContact(connection: string, device: string, now = Date.now()): boolean {
  const value = contact.get(keyOf(connection, device));
  return !!value && now - value.seen <= FRESH_MS;
}

export async function addressRequestsReady(db: Kysely<DigifabDB>, now = new Date()): Promise<Set<string>> {
  const rows = await db.selectFrom("digifab_bambu_status").select(["connection_id", "serial", "state", "updated_at"]).execute();
  const ready = new Set<string>();
  for (const row of rows) {
    const key = keyOf(row.connection_id, row.serial);
    const seen = new Date(row.updated_at).getTime();
    if (!row.state || ["unknown", "offline", "disconnected"].includes(row.state.toLowerCase()) || now.getTime() - seen > FRESH_MS) {
      contact.delete(key);
      continue;
    }
    const before = contact.get(key);
    const since = before && seen - before.seen <= FRESH_MS ? before.since : seen;
    contact.set(key, { since, seen });
    if (now.getTime() - since >= GRACE_MS && (scanned.get(key) ?? -Infinity) >= since) ready.add(key);
  }
  for (const [key, value] of contact) if (now.getTime() - value.seen > FRESH_MS) contact.delete(key);
  return ready;
}
