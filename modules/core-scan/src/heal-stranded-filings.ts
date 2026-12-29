// PERMANENT RECONCILE: a scan whose filing never finished comes back to the
// inbox, keeping where and when it started so Confirm can find its record.
//
// BORN WITH: nothing (a new workspace has no scans; the confirm route's claim
// stamps FILING_CLAIMED_KEY on every filing, so a new workspace's strays carry
// the mark this pass reads).
//
// Confirm claims a row (status resolved) before it creates the record, and
// stamps target_entity_id after. A failure inside the process releases the row;
// a process that dies in between cannot, and the row sat resolved with no
// record: gone from the inbox, shown as filed, nothing made. Only a row the
// claim marked, with no record and no resolved_at (a finished filing, and every
// other door that resolves a row without a record, sets one), is taken, and
// only once the claim is older than a filing can take.

import type { Kysely } from "kysely";
import { sql } from "kysely";
import { explainRepair } from "@cobblr/platform-contract/heal-pass";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { platform, type TenantSweepPass } from "@cobblr/platform-contract";

/** The instant a confirm claimed the row, in suggested_metadata. */
export const FILING_CLAIMED_KEY = "filing_claimed_at";

/** A filing that has not finished this long after its claim is dead. */
export const FILING_CLAIM_GRACE_MS = 10 * 60_000;

interface HealDB {
  core_scan_inbox_items: {
    id: string;
    status: string;
    target_entity_id: string | null;
    resolved_at: Date | null;
    suggested_metadata: unknown;
    created_at: Date;
    updated_at: Date;
  };
}

/** Heal one workspace. Returns how many rows it put back. */
export async function healStrandedFilingsIn(orgId: string, db: Kysely<HealDB>, now: Date = new Date()): Promise<number> {
  const claimedBefore = new Date(now.getTime() - FILING_CLAIM_GRACE_MS).toISOString();
  const back = await db
    .updateTable("core_scan_inbox_items")
    .set({
      status: "pending",
      updated_at: now,
      suggested_metadata: sql`(coalesce(suggested_metadata, '{}'::jsonb) - ${FILING_CLAIMED_KEY}) ||
        jsonb_build_object('filing_interrupted', coalesce(suggested_metadata->'filing_interrupted',
          jsonb_build_object('at', suggested_metadata->>${FILING_CLAIMED_KEY},
            'destination', suggested_metadata->'filing_request'->>'destination')))` as never,
    })
    .where("status", "=", "resolved")
    .where("target_entity_id", "is", null)
    .where("resolved_at", "is", null)
    .where(sql<boolean>`suggested_metadata ? ${FILING_CLAIMED_KEY}`)
    .where(sql<boolean>`(suggested_metadata->>${FILING_CLAIMED_KEY})::timestamptz < ${claimedBefore}::timestamptz`)
    .returning(["id"])
    .execute();
  for (const row of back) await explainRepair(orgId, "core-scan:item", row.id, "The filing claim expired without a completed record link, so the scan returned to the inbox with its saved recovery information.", { status: "resolved" }, { status: "pending" });
  if (back.length) console.log(`[core-scan] org ${orgId}: ${back.length} scan(s) whose filing never finished are back in the inbox`);
  return back.length;
}

/** Registered on the recurring workspace sweep at boot. */
export function strandedFilingsPass(read?: Parameters<typeof narrowSweep>[2]): TenantSweepPass {
  return narrowSweep({
    name: "core-scan.heal-stranded-filings",
    everyMs: FILING_CLAIM_GRACE_MS,
    firstAfterMs: 2 * 60_000,
    module: "core-scan",
    visit: async ({ orgId, db, now }) => { await healStrandedFilingsIn(orgId, db as Kysely<HealDB>, now); },
  }, async ({ db }) => !!await (db as Kysely<HealDB>).selectFrom("core_scan_inbox_items").select("id")
    .where("status", "=", "resolved").where("target_entity_id", "is", null).where("resolved_at", "is", null)
    .where(sql<boolean>`suggested_metadata ? ${FILING_CLAIMED_KEY}`).limit(1).executeTakeFirst(), read);
}

export function registerStrandedFilingsHeal(): void {
  // SAYS-WHY: healStrandedFilingsIn explains only claims it returned to pending, after the update finished.
  platform().sweeps.register(strandedFilingsPass());
}
