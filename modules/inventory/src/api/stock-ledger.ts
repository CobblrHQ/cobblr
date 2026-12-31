// The single writer of the inventory_consumption ledger.
//
// consumption-ledger.md §7.3 ("prevent the class"): with ONE ledger writer, no
// stock path can move a part's qty without leaving a statement line. Before P2,
// three paths decremented qty independently and only ONE of them
// (action-handlers' applyStockDelta) wrote the ledger — the HTTP /stock-adjust
// route and allocation-consume both silently skipped it, so a project consuming
// from a bound skein (and, latently, the per-unit panel's own Open/Use taps,
// which go through /stock-adjust) produced no statement line and the running
// balance disagreed with reality. This helper is the funnel every one of those
// paths now writes through.
//
// It appends ledger and comparison evidence; it never touches inventory_parts.qty. That
// stays with each caller (some scope by instance, some run inside a broader
// transaction), and pairing the two is a per-caller decision:
//   • applyStockDelta / the /stock-adjust route pass the base db — a standalone,
//     best-effort write (a ledger hiccup must not fail the stock change).
//   • allocation-consume passes its open TRANSACTION so the qty decrement, the
//     ledger row, and the allocation status flip commit or roll back together.

import { sql, type Kysely, type Transaction } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { InventoryDB } from "../db.js";

/** A Kysely db OR an open transaction — both satisfy the insert we need. */
export type LedgerExec = Kysely<InventoryDB> | Transaction<InventoryDB>;

export interface ConsumptionEntry {
  operationKey?: string;
  partId: string;
  unit?: string;
  /** Signed: negative = consumed, positive = restocked/opened. */
  delta: number | string;
  reason?: string | null;
  /** Provenance: what drew it down ("allocation", "digifab:job", …). */
  sourceKind?: string | null;
  sourceId?: string | null;
  /** "correction": the count was set to what is actually there. Not use, not
   *  a purchase, so the burn rate never reads it. */
  kind?: "correction" | null;
  /** The line takes back an earlier move (an Undo): a correction, but never
   *  a count of what is there. */
  takesBack?: boolean;
  /** The person who did it; null when nobody did by hand. */
  byUser?: string | null;
  /** When it happened; now when not said. */
  at?: Date;
}

/** A workspace part-way through an upgrade moves stock before it has the
 *  comparison table, and a read of a missing table would undo the move. */
async function openingsThere(exec: LedgerExec): Promise<boolean> {
  const row = (await sql<{ t: string | null }>`select to_regclass('inventory_number_openings')::text as t`.execute(exec)).rows[0];
  return !!row?.t;
}

/** The count changed with no line of its own (a mirror of another system, a
 *  record put back as it was), which is a new starting point, not a fault.
 *  Pass the transaction that wrote the count. */
export async function restartOpening(exec: LedgerExec, partId: string): Promise<void> {
  if (!(await openingsThere(exec))) return;
  await sql`update inventory_number_openings o set unit = p.unit, set_at = now(),
      qty = p.qty - (select coalesce(sum(c.delta), 0) from inventory_consumption c where c.part_id = p.id)
    from inventory_parts p where p.id = o.part_id and o.part_id = ${partId}::uuid`.execute(exec);
}

/** Append one row to inventory_consumption. Throws on failure — the caller
 *  decides whether that's fatal (inside a transaction it should roll back) or
 *  best-effort (a standalone stock change should still succeed). */
export async function recordConsumption(exec: LedgerExec, e: ConsumptionEntry): Promise<void> {
  const reset = e.kind === "correction" && !e.takesBack;
  let opens = await openingsThere(exec);
  if (opens && !reset) {
    // An opening counted in another unit says nothing about this one.
    const opening = await sql`select 1 from inventory_number_openings where part_id = ${e.partId}::uuid
      and unit = (select unit from inventory_parts where id = ${e.partId}::uuid)`.execute(exec);
    opens = !opening.rows.length;
  }
  if (opens && !exec.isTransaction) {
    await exec.transaction().execute(trx => recordConsumption(trx, e));
    return;
  }
  if (opens) {
    // Serialize first balances with movements holding the same part lock.
    await sql`select id from inventory_parts where id = ${e.partId}::uuid for update`.execute(exec);
  }
  await exec
    .insertInto("inventory_consumption")
    .values({
      part_id: e.partId,
      operation_key: e.operationKey ?? null,
      unit: e.unit ?? sql<string>`(select unit from inventory_parts where id = ${e.partId})`,
      delta: String(e.delta),
      reason: e.reason ?? null,
      source_kind: e.sourceKind ?? null,
      source_id: e.sourceId ?? null,
      kind: e.kind ?? null,
      ...(e.takesBack ? { takes_back: true } : {}),
      ...(e.at ? { at: e.at as never } : {}),
      // Who, without every caller having to say: the person this request acts
      // for (null for a wire on a timer, a sync, a job). One writer, so every
      // stock path names its person the same way.
      by_user: e.byUser ?? platform().accounts?.currentUserId?.() ?? null,
    })
    .execute();
  if (opens) {
    await sql`insert into inventory_number_openings (part_id, unit, qty, set_at)
      select p.id, p.unit, p.qty - (select coalesce(sum(c.delta), 0) from inventory_consumption c
        where c.part_id = p.id), now()
      from inventory_parts p where p.id = ${e.partId}::uuid
      on conflict (part_id) do update set unit = excluded.unit, qty = excluded.qty, set_at = excluded.set_at
      where ${reset}::boolean or inventory_number_openings.unit <> excluded.unit`.execute(exec);
  }
}

/** A run of readings from one source is one line: grow it, when it is still the
 *  part's latest line and not yet quiet. */
export async function extendReadingLine(
  exec: LedgerExec,
  e: { partId: string; delta: number; sourceKind: string; sourceId: string; now: Date; quietMs: number },
): Promise<boolean> {
  const last = await exec.selectFrom("inventory_consumption")
    .select(["id", "delta", "source_kind", "source_id", "kind", "at"])
    .where("part_id", "=", e.partId).orderBy("at", "desc").limit(1).executeTakeFirst();
  if (!last || last.kind || last.source_kind !== e.sourceKind || last.source_id !== e.sourceId) return false;
  if (e.now.getTime() - new Date(last.at as unknown as string).getTime() >= e.quietMs) return false;
  await exec.updateTable("inventory_consumption")
    .set({ delta: String(Math.round((Number(last.delta) + e.delta) * 1000) / 1000), at: e.now as never })
    .where("id", "=", last.id).execute();
  return true;
}

/** Whether the part's newest count change was made by a person, after `since`.
 *  A line that cannot say who made it is not a person's. */
export async function countedByHandSince(exec: LedgerExec, partId: string, since: Date | null): Promise<boolean> {
  const last = await exec.selectFrom("inventory_consumption")
    .select(["by_user", "source_kind", "at"])
    .where("part_id", "=", partId).orderBy("at", "desc").limit(1).executeTakeFirst();
  if (!last?.by_user || last.source_kind === "spoolman") return false;
  return !since || new Date(last.at as unknown as string).getTime() > since.getTime();
}
