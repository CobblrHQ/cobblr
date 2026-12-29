// DONE WHEN: no pool linked to an accepted laser plan lacks config.run_id
// on prod, staging and dev. The update predicate below is the residue check.
// BORN WITH: acceptLockedLaserPlan stamps config.run_id in the run transaction.

import { sql, type Kysely } from "kysely";
import { explainRepair, registerHealPass } from "@cobblr/platform-contract/heal-pass";
import type { DigifabDB } from "./db.js";

export async function healLaserRunPools(db: Kysely<DigifabDB>, since: Date, orgId?: string): Promise<number> {
  const result = await sql<{ id: string }>`
    update digifab_pools as p
    set config = p.config || jsonb_build_object('run_id', r.id::text)
    from digifab_production_runs as r
    join digifab_laser_plans as l on l.id = r.laser_plan_id and l.run_id = r.id
    where r.pool_id = p.id and p.config ->> 'run_id' is null and r.created_at < ${since}
    returning p.id
  `.execute(db);
  for (const row of result.rows) await explainRepair(orgId, "digifab:pool", row.id, "This pool belongs to an already accepted laser plan; its run reference was missing.", { run_linked: false }, { run_linked: true });
  return Number(result.numAffectedRows ?? 0n);
}

export function registerLaserRunPoolsHeal(): void {
  registerHealPass({
    name: "digifab.heal-laser-run-pools",
    since: "2026-10-15T17:58:38Z",
    shim: "modules/digifab/src/heal-laser-run-pools.ts",
    module: "digifab",
    visit: ({ orgId, db, since }) => healLaserRunPools(db as Kysely<DigifabDB>, since, orgId),
  });
}
