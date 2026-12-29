// When a printer's tray reading counts as a change.
//
// A report says what the printer reads NOW, never when it became so. Two things look like "somebody loaded a spool"
// and are not: a tray unit that loses its reading for a moment and finds it again, and the first report after a
// restart or a gap, which only shows what changed while nobody was listening. So a different reading waits here
// until it has stood still, and carries whether this server was listening when it changed. A blink leaves no trace.

import { randomUUID } from "node:crypto";
import { noticeTiming } from "../../notice-timing.js";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import type { TrayReading } from "./bambu/tray-reading.js";

/** A slot that names a filament. */
export const SETTLE_MS = 45_000;
/** A slot that went empty, or holds something the printer was not told about: a tray unit reading itself again
 *  passes through both, and a person setting the filament on the printer's screen takes a minute or two. */
export const SETTLE_UNSURE_MS = 3 * 60_000;

type Read = { type: string | null; color: string | null; present?: boolean | null };

/** Two readings that say the same. "Is anything in it" unknown on either side is no difference. */
export const sameReading = (a: Read, b: Read): boolean =>
  (a.type ?? null) === (b.type ?? null) && (a.color ?? null) === (b.color ?? null) && ((a.present ?? null) === null || (b.present ?? null) === null || a.present === b.present);

/** Write down what a report says: a reading that agrees with the settled one ends any pending change, one that
 *  differs starts or continues it. A slot never seen before is only remembered. Returns whether anything waits. */
export async function noteReadings(db: Kysely<DigifabDB>, connId: string, serial: string, readings: readonly TrayReading[], live: boolean, now: Date = new Date()): Promise<boolean> {
  const rows = await db.selectFrom("digifab_tray_readings").selectAll().where("connection_id", "=", connId).where("serial", "=", serial).execute();
  const bySlot = new Map(rows.map((r) => [r.slot, r]));
  let waits = false;
  for (const r of readings) {
    const row = bySlot.get(r.slot);
    if (!row) {
      await db.insertInto("digifab_tray_readings").values({ connection_id: connId, serial, slot: r.slot, source: r.source, tray_type: r.type, tray_color: r.color, present: r.present ?? null }).onConflict((oc) => oc.doNothing()).execute();
      continue;
    }
    const at = db.updateTable("digifab_tray_readings").where("connection_id", "=", connId).where("serial", "=", serial).where("slot", "=", r.slot);
    if (row.source !== r.source) await at.set({ source: r.source }).execute();
    if (sameReading({ type: row.tray_type, color: row.tray_color, present: row.present }, r)) {
      const learned = row.present === null && r.present !== null;
      if (row.pending_since || learned) await at.set({ pending_type: null, pending_color: null, pending_present: null, pending_since: null, pending_chain_id: null, pending_live: null, ...(learned ? { present: r.present } : {}) }).execute();
      continue;
    }
    waits = true;
    if (row.pending_since && sameReading({ type: row.pending_type, color: row.pending_color, present: row.pending_present }, r)) {
      // Another server that was listening all along saw it happen: that is what counts.
      if (live && !row.pending_live) await at.set({ pending_live: true }).execute();
      continue;
    }
    // A slot that keeps changing before it settles was seen changing if any step was.
    await at.set({ pending_type: r.type, pending_color: r.color, pending_present: r.present ?? null, pending_since: now, pending_chain_id: row.pending_chain_id ?? randomUUID(), pending_live: live || row.pending_live === true }).execute();
  }
  return waits;
}

export interface Settled extends TrayReading {
  /** Not news to anybody: noticed after a gap, or the filament that was there before is back. */
  quiet: boolean;
  chainId: string;
  before: Read;
  waitedSince: Date;
}

/** The pending changes that have stood still long enough, as readings, and whether others still wait. */
export async function settledReadings(db: Kysely<DigifabDB>, connId: string, serial: string, now: Date = new Date()): Promise<{ settled: Settled[]; waits: boolean }> {
  const rows = await db.selectFrom("digifab_tray_readings").selectAll().where("connection_id", "=", connId).where("serial", "=", serial).execute();
  const last = Math.max(0, ...rows.map((r) => Number(r.slot)));
  const settled: Settled[] = [];
  let waits = false;
  for (const r of rows) {
    if (!r.pending_since) continue;
    if (now.getTime() - new Date(r.pending_since).getTime() < (r.pending_type ? SETTLE_MS : SETTLE_UNSURE_MS)) { waits = true; continue; }
    const back = !!r.pending_type && r.held_type === r.pending_type && r.held_color === r.pending_color;
    // The external holder is the slot after the last tray (tray-reading.ts).
    const ext = Number(r.slot) === last && last % 4 === 1;
    settled.push({ slot: r.slot, type: r.pending_type, color: r.pending_color, present: r.pending_present, source: r.source ?? (ext ? "ext" : `ams-${r.slot}`), quiet: noticeTiming(r.pending_live === true, new Date(r.changed_at), new Date(r.pending_since)).kind === "late" || back, chainId: r.pending_chain_id ?? randomUUID(), before: { type: r.tray_type, color: r.tray_color, present: r.present }, waitedSince: new Date(r.pending_since) });
  }
  return { settled: settled.sort((a, b) => Number(a.slot) - Number(b.slot)), waits };
}
