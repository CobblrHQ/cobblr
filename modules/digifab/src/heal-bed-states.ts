// DONE WHEN: every printer that has a Cobblr job or an observed print made before the pass's `since` has a digifab_bed_state row on
// prod, staging and dev. The inserts below are the residue check: each skips a printer that already has a row, so a settled workspace
// is a handful of cheap statements that insert nothing.
// BORN WITH: claimBedForStart / recordPrintEnded / observedPrintStarted (bed-state.ts) create the row the first time a printer is
// started, ends a print or is watched, so a printer set up now has its row from its first print.
//
// THE RULE (what an existing printer starts as):
//   1. an open bed-clear attention row (reason print-completed, print-failed or print-cancelled): Needs clearing, how it ended
//      read from the reason, the print it names kept. The attention row stays; it is how Needs clearing looks.
//   2. else a Cobblr job still on the machine (any status that is neither queued nor ended), or an observed print still printing:
//      Printing. Nothing says its bed is free.
//   3. else a printer that has had a print and nothing says otherwise: Clear.
//   A printer with no print on record has no row and reads as Clear. A row that already exists is never touched.
import { sql, type Kysely } from "kysely";
import { registerHealPass } from "@cobblr/platform-contract/heal-pass";
import type { DigifabDB } from "./db.js";

export async function healBedStates(db: Kysely<DigifabDB>, since: Date): Promise<number> {
  let n = 0;
  const run = async (q: ReturnType<typeof sql>) => { n += Number((await q.execute(db)).numAffectedRows ?? 0n); };
  await run(sql`
    insert into digifab_bed_state (connection_id, remote_device_id, state, print_ref, print_kind, ended_how, state_since)
    select a.connection_id, a.remote_device_id, 'needs_clearing', a.job_id::text, case when a.job_id is null then null else 'job' end,
      case a.reason when 'print-completed' then 'finished' when 'print-cancelled' then 'cancelled' else 'failed' end, a.created_at
    from digifab_device_attention a
    where a.reason in ('print-completed', 'print-failed', 'print-cancelled') and a.created_at < ${since}
    on conflict (connection_id, remote_device_id) do nothing`);
  await run(sql`
    insert into digifab_bed_state (connection_id, remote_device_id, state, print_ref, print_kind)
    select distinct on (j.connection_id, j.target_device) j.connection_id, j.target_device, 'printing', j.id::text, 'job'
    from digifab_jobs j
    where j.connection_id is not null and j.target_device is not null
      and j.status not in ('queued', 'completed', 'failed', 'cancelled') and j.created_at < ${since}
    order by j.connection_id, j.target_device, j.created_at desc
    on conflict (connection_id, remote_device_id) do nothing`);
  await run(sql`
    insert into digifab_bed_state (connection_id, remote_device_id, state, print_ref, print_kind)
    select distinct on (o.connection_id, o.serial) o.connection_id::uuid, o.serial, 'printing', o.id::text, 'observed'
    from digifab_observed_prints o
    where o.status = 'printing' and o.ended_at is null and o.created_at < ${since}
      and o.connection_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    order by o.connection_id, o.serial, o.created_at desc
    on conflict (connection_id, remote_device_id) do nothing`);
  await run(sql`
    insert into digifab_bed_state (connection_id, remote_device_id, state)
    select distinct j.connection_id, j.target_device, 'clear'
    from digifab_jobs j
    where j.connection_id is not null and j.target_device is not null and j.created_at < ${since}
      and j.status in ('completed', 'failed', 'cancelled')
    on conflict (connection_id, remote_device_id) do nothing`);
  await run(sql`
    insert into digifab_bed_state (connection_id, remote_device_id, state)
    select distinct o.connection_id::uuid, o.serial, 'clear'
    from digifab_observed_prints o
    where o.ended_at is not null and o.created_at < ${since}
      and o.connection_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    on conflict (connection_id, remote_device_id) do nothing`);
  return n;
}

export function registerBedStatesHeal(): void {
  // SAYS-WHY: Rebuilds the bed cache from already recorded attention, job and observed-print verdicts. It neither changes those verdicts nor sends a new command.
  registerHealPass({
    name: "digifab.heal-bed-states",
    since: "2026-12-17T23:00:00Z",
    shim: "modules/digifab/src/heal-bed-states.ts",
    module: "digifab",
    visit: ({ db, since }) => healBedStates(db as Kysely<DigifabDB>, since),
  });
}
