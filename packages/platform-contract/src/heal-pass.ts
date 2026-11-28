// A one-shot heal is a registered sweep pass, not a private walk.
//
// A module's boot heal used to walk every workspace itself, from onBoot, at
// the same moment as every other module's boot work. Each opened and released
// one pool at a time and was correct alone; together, on staging (340
// workspaces with core-scan), core-scan's two heals failed 339 and 340
// workspaces on "remaining connection slots are reserved for roles with the
// SUPERUSER attribute", so the heal-filed-into shim had never healed anything
// there and the unconfirmed-identifier heal (#3647) reached one workspace of
// 341. The kernel's sweep scheduler (api/src/platform/tenant-sweeps.ts)
// already has the answer for periodic passes: one walk, one connection
// budget, a boot stagger, a workspace whose pool cannot open retried after a
// short wait. This puts a heal on it.
//
// A workspace a visit finds nothing to heal in is not opened again for the
// life of the process, so after the first clean round a heal costs nothing.
// The shim's count reaches /healthz (noteHealShim) the moment the round has
// visited every workspace it meant to. A round that did not reach one is
// reported when the next round starts. (Reporting only then lost every report
// on staging, which restarts more often than a round's cadence.) A workspace
// meant to be visited and not read counts as a failure in every report until a
// visit reads it: the walk stops offering one that keeps failing, and a report
// without it would say everything was read.

import { platform } from "@cobblr/platform-contract/platform-runtime";

/** How often a heal looks again at the workspaces it has not seen clean. */
export const HEAL_EVERY_MS = 30 * 60_000;
/** The first round, after the boot's own work has settled. */
export const HEAL_FIRST_AFTER_MS = 2 * 60_000;

export interface HealVisit {
  orgId: string;
  /** The workspace's db, open for this visit (cast to the module's schema). */
  db: unknown;
  /** The visit takes only rows made before this: the later of the pass's
   *  merge (`since` on the pass) and the first time this instance ran a build
   *  carrying it. Old code wrote the broken shape until its box upgraded. */
  since: Date;
}

export interface HealPass {
  /** `<module>.heal-<what>`: unique, and the pass's advisory-lock name. */
  name: string;
  /** The shim's path, as /healthz reports it and its DONE WHEN names it. */
  shim: string;
  /** Only workspaces with this module enabled. */
  module?: string;
  /** When the fix merged, as an ISO instant. The visit takes only rows made
   *  before the later of this and the first time this instance ran a build
   *  carrying the pass (`since` on the visit), whatever their shape (#7282). A
   *  box on 2026.8.1 or an older nightly kept writing the broken shape after the
   *  merge, until it upgraded: a heal limited by the merge alone left those rows
   *  (run 55860), so no heal compares a row's date to a date of its own
   *  (lint:heal-shims). Choosing rows by shape alone
   *  rewrote rows a test, an import or a restore had just made in the shape
   *  the heal was written for: five of fifty-five freshly imported scans were
   *  renamed mid-test and main went red (be2d28370). Required, so a heal
   *  cannot be written without it; lint:heal-shims holds each visit to using
   *  it. */
  since: string;
  /** Heal one workspace; answer how many rows needed it (0 = clean). A
   *  visit that found rows it cannot heal answers `{ found, settled: true }`:
   *  they still count toward the shim's DONE WHEN, and the workspace is not
   *  reopened every round for rows nothing can change. */
  visit: (v: HealVisit) => Promise<number | { found: number; settled: boolean }>;
}

/** Every heal registered in this process, by name: a test runs each by name
 *  (a heal never touches a row made after its fix). */
const healNames = new Set<string>();
export function registeredHealPasses(): string[] {
  return [...healNames].sort();
}

export function registerHealPass(pass: HealPass): void {
  const merged = new Date(pass.since);
  if (Number.isNaN(merged.getTime())) throw new Error(`[heal] ${pass.name}: since "${pass.since}" is not a date`);
  healNames.add(pass.name);
  // This boot is the first run of the pass here unless the platform remembers an earlier one.
  const bootedAt = new Date();
  let arrival: Promise<Date> | null = null;
  const since = async (): Promise<Date> => {
    arrival ??= platform().health.healArrival({ name: pass.name, shim: pass.shim, since: merged }, bootedAt).catch((err) => {
      arrival = null;
      throw err;
    });
    const arrived = await arrival;
    return arrived > merged ? arrived : merged;
  };
  /** Workspaces not reopened, with the rows each still holds that no visit
   *  can heal: carried into every report, so a skipped workspace never reads
   *  as a clean one. */
  const settled = new Map<string, number>();
  const residue = () => [...settled.values()].reduce((a, b) => a + b, 0);
  /** Meant to be visited and not read since: its pool would not open, its visit
   *  lock was busy, or the visit threw. */
  const unread = new Set<string>();
  let round: { found: number; todo: string[]; reached: Set<string> } | null = null;
  const report = () => {
    if (!round) return;
    for (const id of round.todo) if (!round.reached.has(id)) unread.add(id);
    void platform().health.noteHealShim(pass.shim, round.found + residue(), unread.size);
    round = null;
  };
  platform().sweeps.register({
    name: pass.name,
    everyMs: HEAL_EVERY_MS,
    firstAfterMs: HEAL_FIRST_AFTER_MS,
    ...(pass.module ? { module: pass.module } : {}),
    candidates: async (orgIds, { named }) => {
      report();
      // A workspace asked for by id is visited even when a round found it
      // clean: rows can arrive after that round (a restore, a test planting
      // the old shape), and a heal run on request that silently did nothing
      // reads as a heal that ran.
      const todo = named ? orgIds : orgIds.filter((id) => !settled.has(id));
      if (!todo.length) {
        void platform().health.noteHealShim(pass.shim, residue(), unread.size);
        return [];
      }
      round = { found: 0, todo: [...todo], reached: new Set() };
      return todo;
    },
    visit: async ({ orgId, db }) => {
      const mine = round;
      try {
        const out = await pass.visit({ orgId, db, since: await since() });
        const found = typeof out === "number" ? out : out.found;
        unread.delete(orgId);
        if (found === 0) settled.set(orgId, 0);
        else if (typeof out === "object" && out.settled) settled.set(orgId, found);
        else {
          settled.delete(orgId);
          if (mine) mine.found += found;
        }
        return { found };
      } catch (err) {
        unread.add(orgId);
        settled.delete(orgId);
        throw err;
      } finally {
        // The round's last visit reports it; a later round's gate would
        // otherwise be the only door, and a restart closes that one.
        mine?.reached.add(orgId);
        if (mine && round === mine && mine.todo.every((id) => mine.reached.has(id))) report();
      }
    },
  });
}
