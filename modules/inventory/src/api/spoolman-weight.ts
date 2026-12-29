import { deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
// A weight read from Spoolman has fallen or risen. Reading once a minute must
// not write a History line or fire an automation once a minute: one run of
// falling weight (a print) is one statement line that grows, its change is
// announced when the run ends, and "running low" only when the minimum is
// crossed.
import { sql, type Kysely } from "kysely";
import type { InventoryDB } from "../db.js";
import { extendReadingLine, recordConsumption } from "./stock-ledger.js";
import { stockMoved } from "./stock-moved.js";

/** A pause longer than this ends a run. */
export const RUN_QUIET_MS = 30 * 60_000;

interface Run { from: number; at: string }

export interface ReadWeight {
  partId: string;
  connectionId: string;
  before: number;
  after: number;
  minQty: number | null;
  run: Run | null;
  /** The record was not Spoolman's until now, so the difference is not use. */
  adopted: boolean;
  now: Date;
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** The automatic read's count. A spool nobody touched takes Spoolman's number.
 *  A hand correction stays: what Spoolman takes off after it comes off the
 *  corrected figure. After a gap in reading, what Spoolman took off may already
 *  be in the correction, so the correction stands alone. */
export function keepCorrection(w: { cobblr: number; spoolman: number; last: unknown; fresh: boolean }): number {
  if (typeof w.last !== "number" || round(w.cobblr) === w.last) return w.spoolman;
  if (!w.fresh) return round(w.cobblr);
  return Math.max(0, round(w.cobblr + w.spoolman - w.last));
}

async function saveRun(db: Kysely<InventoryDB>, partId: string, run: Run | null): Promise<void> {
  await db.updateTable("inventory_parts")
    .set({ metadata: run
      ? sql`coalesce(metadata, '{}'::jsonb) || ${JSON.stringify({ spoolman_run: run })}::jsonb` as never
      : sql`coalesce(metadata, '{}'::jsonb) - 'spoolman_run'` as never })
    .where("id", "=", partId)
    .execute();
}

async function announce(db: Kysely<InventoryDB>, orgId: string, partId: string, from: number, to: number, minQty: number | null, crossedLow: boolean): Promise<void> {
  const delta = round(to - from);
  if (delta === 0) return;
  await stockMoved(db, orgId, {
    partId, delta, newQty: to, minQty, ledger: false, reason: "Read from Spoolman",
    ...(crossedLow ? {} : { announceLow: false as const }),
  });
}

export async function weightRead(db: Kysely<InventoryDB>, orgId: string, w: ReadWeight): Promise<void> {
  const delta = round(w.after - w.before);
  if (delta === 0) return;
  const line = { partId: w.partId, delta, reason: "Read from Spoolman", sourceKind: "spoolman", sourceId: w.connectionId, at: w.now };
  const fresh = !!w.run && w.now.getTime() - Date.parse(w.run.at) < RUN_QUIET_MS;
  if (w.run && !fresh) await announce(db, orgId, w.partId, w.run.from, w.before, w.minQty, false);
  if (delta > 0 || w.adopted) {
    await recordConsumption(db, { ...line, kind: "correction" });
    await saveRun(db, w.partId, null);
    await announce(db, orgId, w.partId, fresh ? w.run!.from : w.before, w.after, w.minQty, false);
    return;
  }
  const extended = fresh && await extendReadingLine(db, { ...line, now: w.now, quietMs: RUN_QUIET_MS });
  if (!extended) await recordConsumption(db, line);
  const from = fresh ? w.run!.from : w.before;
  const min = w.minQty ?? 0;
  const crossedLow = min > 0 && w.before > min && w.after <= min;
  const ranOut = w.before > 0 && w.after <= 0;
  const say = crossedLow || ranOut;
  await saveRun(db, w.partId, { from: say ? w.after : from, at: w.now.toISOString() });
  if (say) await announce(db, orgId, w.partId, from, w.after, w.minQty, crossedLow);
}

/** Announce the runs that have gone quiet. */
export async function settleRuns(db: Kysely<InventoryDB>, orgId: string, now: Date): Promise<void> {
  const rows = await db.selectFrom("inventory_parts").select(["id", "qty", "min_qty", "metadata"])
    .where(sql<boolean>`metadata->'spoolman_run' is not null`).execute();
  for (const row of rows) {
    const run = row.metadata.spoolman_run as Run;
    if (now.getTime() - Date.parse(run.at) < RUN_QUIET_MS) continue;
    await db.transaction().execute(async trx => {
      await saveRun(trx, row.id, null);
      await announce(trx, orgId, row.id, run.from, Number(row.qty), row.min_qty == null ? null : Number(row.min_qty), false);
    });
    await deliverKeptEvents(orgId, db, [`inventory:${row.id}`]);
  }
}
