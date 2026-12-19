// Filament that leaves a spool without being in the model (#9953): the purge
// when a filament is loaded and the prime line a printer draws before a print.
// Each is its own ledger line, so a spool's history says what it went on.

import { platform } from "@cobblr/platform-contract";
import { normaliseActionResult } from "@cobblr/platform-contract/action-result";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";

export const DEFAULT_PURGE_G = 2;
export const DEFAULT_PRIME_G = 0.5;

export type PurgeKind = "purge" | "prime";
export const PURGE_SOURCE: Record<PurgeKind, string> = { purge: "digifab:purge", prime: "digifab:prime" };

/** A printer's setting: null (never set) is the default; 0 is off. */
export function gramsSetting(stored: string | number | null | undefined, fallback: number): number {
  if (stored == null) return fallback;
  const n = Number(stored);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** One purge per spool loaded into a slot: loading it again within the window (the
 *  owner's tap after the follow already did it) is the same load. */
export const PURGE_WINDOW_MS = 10 * 60_000;
export const purgeSourceId = (machineId: string, slot: string, partId: string, at: Date) =>
  `${machineId}:${slot}:${partId}:${Math.floor(at.getTime() / PURGE_WINDOW_MS)}`;

/** A printer's own purge and prime-line grams (its page sets them; unset is the default). */
export async function purgeSettings(db: Kysely<DigifabDB>, machineId: string): Promise<{ purge_g: number; prime_g: number }> {
  const row = await db.selectFrom("digifab_machine_slots").select(["load_purge_g", "prime_line_g"]).where("machine_id", "=", machineId).executeTakeFirst();
  return { purge_g: gramsSetting(row?.load_purge_g, DEFAULT_PURGE_G), prime_g: gramsSetting(row?.prime_line_g, DEFAULT_PRIME_G) };
}

/** Take a grams line off a spool as its own ledger entry (once per source). Never throws: a missed purge must not undo a load. */
export async function takeOffSpool(orgId: string, partId: string, grams: number, kind: PurgeKind, reason: string, sourceId: string): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  if (!(grams > 0)) return { ok: true, skipped: true };
  try {
    const result = normaliseActionResult(await platform().actions.invoke("inventory:adjust-stock", {
      orgId, userId: null, entity: { kind: "inventory:part", id: partId },
      args: { partId, delta: -grams, unit: "g", once: true, reason, sourceKind: PURGE_SOURCE[kind], sourceId },
      event: { name: "digifab.filament.purged", payload: { kind, sourceId }, actor: { user_id: null, display_name: null, auth_method: "system" }, timestamp: new Date().toISOString(), trigger_type: "event" },
    }), "inventory:adjust-stock");
    return result.ok ? { ok: true } : { ok: false, skipped: result.skipped, error: result.error };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/** A spool was loaded into a slot: the printer purged some of it. */
export async function purgeOnLoad(db: Kysely<DigifabDB>, orgId: string, machineId: string, partId: string, slot: string, now = new Date()): Promise<void> {
  const { purge_g } = await purgeSettings(db, machineId);
  await takeOffSpool(orgId, partId, purge_g, "purge", "Purged on loading", purgeSourceId(machineId, slot, partId, now));
}
