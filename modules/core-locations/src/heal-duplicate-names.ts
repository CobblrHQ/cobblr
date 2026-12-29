// One-shot heal: two places of one name in one place, made before a kept
// duplicate was stored as the person's choice (migrations/0008). Some were
// kept on purpose (allow_duplicate), some came from doors that never asked
// (a move, a keyed import), and nothing recorded which. Guessing would rename
// a choice someone made, so nothing is renamed: in each group of same-named
// places under one parent, every one but the oldest is marked duplicate_ok,
// as if it had been kept. /healthz carries only how many were marked, never
// a name.
//
// DONE WHEN: no parent has two places of one name both without duplicate_ok.
// Check with, per tenant:
//   select count(*) from (select 1 from core_locations_locations where not duplicate_ok group by parent_id, lower(btrim(name)) having count(*) > 1) d;
// When it reads 0 on prod, app, try and staging, the unique index over
// (parent, name) where not duplicate_ok can ship; then delete this file and
// its registration in api/index.ts.
//
// BORN WITH: every door that makes or moves a place asks the name rule
// (siblings.ts, place-move.ts, the import plan), and the ones that keep a
// duplicate store duplicate_ok (rememberDuplicateChoice).

import { sql, type Kysely } from "kysely";
import { explainRepair, registerHealPass } from "@cobblr/platform-contract/heal-pass";
import type { CoreLocationsDB } from "./db.js";

export async function healDuplicateNames(db: Kysely<CoreLocationsDB>, since: Date, orgId?: string): Promise<number> {
  const r = await sql<{ id: string }>`
    with unmarked as (
      select id, created_at,
             row_number() over (partition by parent_id, lower(btrim(name)) order by created_at, id) as n
      from core_locations_locations
      where not duplicate_ok
    )
    update core_locations_locations l set duplicate_ok = true
    from unmarked u
    where l.id = u.id and u.n > 1 and u.created_at < ${since}
    returning l.id
  `.execute(db);
  for (const row of r.rows) await explainRepair(orgId, "core-locations:location", row.id, "Older same-named places were kept as duplicates rather than guessing which name a person meant.", { duplicate_ok: false }, { duplicate_ok: true });
  return r.rows.length;
}

export function registerDuplicateNamesHeal(): void {
  registerHealPass({
    name: "core-locations.heal-duplicate-names",
    since: "2026-11-28T18:00:00Z",
    shim: "modules/core-locations/src/heal-duplicate-names.ts",
    module: "core-locations",
    visit: ({ db, orgId, since }) => healDuplicateNames(db as Kysely<CoreLocationsDB>, since, orgId),
  });
}
