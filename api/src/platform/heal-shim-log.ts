// Whether a one-shot heal shim still has anything to do, on this deployment.
//
// PERMANENT RECONCILE — this is not a shim itself; it is what lets the shims
// retire. Every one carries a `DONE WHEN:` line naming the condition under
// which it gets deleted (lint:heal-shims keeps the line honest), and until now
// nothing ever checked whether that condition had come true: the deletion pass
// was a person reading boot logs on every deployment, with no owner, schedule
// or trigger. That is how the lens shims sat a month past their cutover, the
// incident lint:heal-shims cites as its own reason for existing.
//
// Two things made the reading worse than it looks. A boot log dies with its
// container, so "reports 0 consistently" is unanswerable the moment a
// deployment restarts. And some deployments are not ones whose logs anybody
// reads at all, usually the ones carrying the newest users.
//
// So each pass records what it found, and /healthz reports it. `zero_since` is
// the column that matters: set the first time a pass finds nothing and fails
// nowhere and cleared the moment it finds something. A workspace it cannot read
// leaves the date where it was: not reading is not finding. `last_failed` says
// so, and no shim reads DELETABLE while it is above zero.
// "Nothing anywhere since <date>" is then a fact anybody can read over HTTPS,
// and deleting a shim stops being a judgement call (#3453).
//
// Each shim records ITSELF, keyed by its own repo path, so the answer names
// the file to delete and lint:heal-shims can hold every `DONE WHEN:` file to
// recording (or to saying why its condition is not a count).
import { sql } from "kysely";
import { forgetSettledInProcess } from "@cobblr/platform-contract/heal-pass";
import { meta } from "../db/meta.js";

/** What one deployment knows about one shim. */
export interface HealShimRun {
  shim: string;
  last_run_at: Date;
  last_found: number;
  last_failed: number;
  zero_since: Date | null;
}

/** Why a pass's result is not recorded: it never looked. A pass told to skip
 *  history returns zero by construction, and a zero it never measured must
 *  not start the clock that deletes it. */
function skipped(): boolean {
  return process.env.COBBLR_SKIP_HISTORICAL_MIGRATIONS === "1";
}

const count = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);

/** Record what a pass found. `found` is how much of its DONE WHEN was still
 *  untrue when it looked, in the unit the condition speaks in (workspaces,
 *  rows): what it FOUND, not what it fixed, because a candidate it skips
 *  (ambiguous, refused) still stands between the shim and its deletion.
 *  `failed` is how many workspaces it could not read, whose candidates it
 *  therefore never counted. Only a pass that found nothing AND failed nowhere
 *  counts toward retirement. Never throws: a boot must not fail because a
 *  bookkeeping row would not write. */
export async function noteHealShim(shim: string, found: number, failed = 0, now: Date = new Date()): Promise<void> {
  if (skipped()) return;
  const t = count(found);
  const f = count(failed);
  const clean = t === 0 && f === 0;
  try {
    await meta
      .insertInto("heal_shim_runs")
      .values({ shim, last_run_at: now, last_found: t, last_failed: f, zero_since: clean ? now : null })
      .onConflict((oc) =>
        oc.column("shim").doUpdateSet((eb) => ({
          last_run_at: now,
          last_found: t,
          last_failed: f,
          // Work found restarts the clock. A clean pass keeps the date it first
          // went clean, or starts it now. A pass that only failed to read leaves
          // it: one visit lock held by another api restarted every clock at once.
          zero_since: t > 0 ? eb.val(null) : clean ? eb.fn.coalesce("heal_shim_runs.zero_since", eb.val(now)) : eb.ref("heal_shim_runs.zero_since"),
        })),
      )
      .execute();
    cache = null;
  } catch (err) {
    console.warn(`[heal-shims] could not record ${shim}:`, (err as Error).message);
  }
}

/** When this instance first ran a build carrying the heal pass `name`, written the
 *  first time it asks and read back ever after. A heal takes only rows made before the
 *  later of its merge and this instant: a box on 2026.8.1 or an older nightly kept
 *  writing the broken shape after the merge, until it upgraded (run 55860), and a row
 *  made after this instant was made by this build, so a test, an import or a restore
 *  made today is never rewritten (#7282). A pass this instance already ran before the
 *  arrivals were kept (it has a heal_shim_runs row) arrived with its merge, which keeps
 *  every deployment that ran it as it was. Throws when the platform database cannot
 *  answer: a visit that cannot know its rows waits for the next round. */
export async function healArrival(pass: { name: string; shim: string; since: Date }, bootedAt: Date): Promise<Date> {
  const ranBefore = await meta.selectFrom("heal_shim_runs").select("shim").where("shim", "=", pass.shim).executeTakeFirst();
  await meta
    .insertInto("heal_pass_arrivals")
    .values({ name: pass.name, arrived_at: ranBefore ? pass.since : bootedAt })
    .onConflict((oc) => oc.column("name").doNothing())
    .execute();
  const row = await meta.selectFrom("heal_pass_arrivals").select("arrived_at").where("name", "=", pass.name).executeTakeFirstOrThrow();
  return row.arrived_at;
}

/** A mark older than this is looked at again, so rows that reach a workspace
 *  some other way (a restore, an import) are found within a fortnight. */
export const HEAL_SETTLED_RECHECK_MS = 14 * 24 * 60 * 60_000;

/** The workspaces a heal pass found clean on an earlier run, with the rows each
 *  still holds that no visit can heal. Throws when the platform database cannot
 *  answer: the pass then works from memory and asks again next round. */
export async function healSettledLoad(pass: string, now: Date = new Date()): Promise<Map<string, number>> {
  const rows = await meta
    .selectFrom("heal_pass_settled")
    .select(["org_id", "residue"])
    .where("pass", "=", pass)
    .where("settled_at", ">", new Date(now.getTime() - HEAL_SETTLED_RECHECK_MS))
    .execute();
  return new Map(rows.map((r) => [r.org_id, r.residue]));
}

/** Remember workspaces a heal pass found clean. A workspace that is not a uuid
 *  (a test's) or that was deleted meanwhile is left out; never throws. */
export async function healSettledSave(pass: string, rows: Array<{ orgId: string; residue: number }>, now: Date = new Date()): Promise<void> {
  if (skipped()) return;
  const real = rows.filter((r) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.orgId));
  if (!real.length) return;
  try {
    for (let i = 0; i < real.length; i += 500) {
      const chunk = real.slice(i, i + 500);
      await sql`
        insert into heal_pass_settled (pass, org_id, residue, settled_at)
        select ${pass}, o.id, v.residue, ${now}
          from unnest(${chunk.map((r) => r.orgId)}::uuid[], ${chunk.map((r) => count(r.residue))}::int[]) as v(id, residue)
          join orgs o on o.id = v.id
        on conflict (pass, org_id) do update set residue = excluded.residue, settled_at = excluded.settled_at`.execute(meta);
    }
  } catch (err) {
    console.warn(`[heal-shims] could not remember the settled workspaces of ${pass}:`, (err as Error).message);
  }
}

/** A workspace restored from a backup or imported over holds rows no heal has
 *  seen: forget every pass's mark on it, here and (at their next round) on every
 *  api. Never throws. */
export async function forgetHealSettled(orgId: string): Promise<void> {
  await forgetSettledInProcess(orgId);
  try {
    await sql`delete from heal_pass_settled where org_id = ${orgId}`.execute(meta);
  } catch (err) {
    console.warn(`[heal-shims] could not clear the settled marks of ${orgId}:`, (err as Error).message);
  }
}

let cache: { at: number; rows: HealShimRun[] } | null = null;
const CACHE_MS = 5_000;

/** Every shim's last word on this deployment, for /healthz. `null` when the
 *  table cannot be read: a deployment that cannot answer is not one that
 *  answered "nothing recorded", and the reader has to be able to tell.
 *  Cached for a few seconds, because /healthz is polled by every open tab
 *  and these rows change only when a pass runs (which clears this
 *  process's cache; another replica's write is seen within the window). */
export async function healShimRuns(now: number = Date.now()): Promise<HealShimRun[] | null> {
  if (cache && now - cache.at < CACHE_MS) return cache.rows;
  try {
    const rows = (await meta
      .selectFrom("heal_shim_runs")
      .select(["shim", "last_run_at", "last_found", "last_failed", "zero_since"])
      .orderBy("shim", "asc")
      .execute()) as HealShimRun[];
    cache = { at: now, rows };
    return rows;
  } catch {
    return null;
  }
}
