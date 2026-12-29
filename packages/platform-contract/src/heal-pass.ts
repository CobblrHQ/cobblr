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
// A workspace a visit finds nothing to heal in is not opened again, so after
// the first clean round a heal costs nothing. That is remembered across
// restarts (healSettledLoad/Save, kept a fortnight): it used to live in memory
// only, so every release reopened every workspace once for each of about 76
// passes, half an hour of busy connections at 5,000 workspaces (PERF-08).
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
  why?: string;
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
  /** BUMP THIS when you widen or improve the heal's rule (default 1). A workspace
   *  a visit found clean is remembered across restarts, under the pass's name,
   *  its `since` and this revision; an improved heal that keeps its name and
   *  revision is skipped for every workspace already marked clean, for up to
   *  14 days. Changing `since` or `revision` makes every workspace visited again
   *  on the next boot. */
  revision?: number;
  /** Boot-sensitive eligibility must be reconsidered after a restart. */
  processOnly?: boolean;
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

/** Each registered pass's way to forget one workspace, for forgetSettledInProcess. */
const forgetters = new Set<(orgId: string) => Promise<void>>();
/** A workspace's rows may have changed under its marks (a restore or an import
 *  finished): every pass in this process forgets it settled. The table side is
 *  cleared by the caller after pending saves finish, and other apis drop it
 *  at their next round. */
export async function forgetSettledInProcess(orgId: string): Promise<void> {
  await Promise.all([...forgetters].map((f) => f(orgId)));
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
  /** What the platform's table says for this pass's definition: name, since, revision. */
  const markKey = `${pass.name}@${pass.since}#r${pass.revision ?? 1}`;
  /** Durable marks, including local saves: a later read missing one drops it. */
  const fromTable = new Set<string>();
  const expires = new Map<string, number>();
  let saving: Promise<void> = Promise.resolve();
  const generations = new Map<string, number>();
  let invalidations = 0;
  forgetters.add((orgId) => {
    generations.set(orgId, (generations.get(orgId) ?? 0) + 1);
    invalidations++;
    settled.delete(orgId);
    expires.delete(orgId);
    fromTable.delete(orgId);
    unsaved = unsaved.filter((u) => u.orgId !== orgId);
    return saving;
  });
  /** Settled in this process and not yet written down. */
  let unsaved: Array<{ orgId: string; residue: number }> = [];
  const save = () => {
    if (!unsaved.length) return;
    const rows = unsaved;
    unsaved = [];
    saving = saving.then(() => platform().health.healSettledSave(markKey, rows)).catch((err) => {
      console.warn(`[heal] ${pass.name}: could not save settled workspaces:`, (err as Error).message);
    });
  };
  /** What the table holds, read each round: another api's restore clears a
   *  mark here too, and a read that failed leaves the pass working from what
   *  it has seen. */
  const remember = async (): Promise<void> => {
    for (const [id, until] of expires) if (until <= Date.now()) {
      expires.delete(id);
      settled.delete(id);
    }
    if (pass.processOnly) return;
    await saving;
    try {
      const generation = invalidations;
      const rows = await platform().health.healSettledLoad(markKey);
      if (generation !== invalidations) return;
      for (const id of [...fromTable]) if (!rows.has(id)) { fromTable.delete(id); settled.delete(id); }
      for (const [id, residue] of rows) if (!settled.has(id)) {
        settled.set(id, residue);
        expires.set(id, Date.now() + 14 * 24 * 60 * 60_000);
        fromTable.add(id);
      }
    } catch (err) {
      console.warn(`[heal] ${pass.name}: could not read what an earlier run settled:`, (err as Error).message);
    }
  };
  const residue = () => [...settled.values()].reduce((a, b) => a + b, 0);
  /** Meant to be visited and not read since: its pool would not open, its visit
   *  lock was busy, or the visit threw. */
  const unread = new Set<string>();
  let round: { found: number; todo: string[]; reached: Set<string> } | null = null;
  const report = () => {
    if (!round) return;
    for (const id of round.todo) if (!round.reached.has(id)) unread.add(id);
    void platform().health.noteHealShim(pass.shim, round.found + residue(), unread.size);
    save();
    round = null;
  };
  platform().sweeps.register({
    name: pass.name,
    why: pass.why ?? "Older records were checked against the repaired rule.",
    everyMs: HEAL_EVERY_MS,
    firstAfterMs: HEAL_FIRST_AFTER_MS,
    ...(pass.module ? { module: pass.module } : {}),
    candidates: async (orgIds, { named }) => {
      report();
      await remember();
      // A workspace asked for by id is visited even when a round found it
      // clean: rows can arrive after that round (a restore, a test planting
      // the old shape), and a heal run on request that silently did nothing
      // reads as a heal that ran.
      const todo = named ? orgIds : orgIds.filter((id) => !settled.has(id));
      if (!todo.length) {
        void platform().health.noteHealShim(pass.shim, residue(), unread.size);
        save();
        return [];
      }
      round = { found: 0, todo: [...todo], reached: new Set() };
      return todo;
    },
    visit: async ({ orgId, db }) => {
      const mine = round;
      const generation = generations.get(orgId);
      try {
        const out = await pass.visit({ orgId, db, since: await since() });
        const found = typeof out === "number" ? out : out.found;
        if (generation !== generations.get(orgId)) {
          unread.add(orgId);
          if (mine) mine.found += found;
          return { found };
        }
        unread.delete(orgId);
        if (found === 0 || (typeof out === "object" && out.settled)) {
          settled.set(orgId, found);
          expires.set(orgId, Date.now() + 14 * 24 * 60 * 60_000);
          if (!pass.processOnly) {
            fromTable.add(orgId);
            unsaved.push({ orgId, residue: found });
          }
          if (unsaved.length >= 200) save();
        } else {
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

/** A repair that writes directly rather than through a record writer still
 * uses the platform's one explanation writer. Old direct callers without a
 * workspace can exercise the repair; registered visits always provide it. */
export async function explainRepair(orgId: string | undefined, kind: string, id: string, rule: string, before: unknown, after: unknown, receipt?: unknown, about?: readonly string[]): Promise<void> {
  if (!orgId) return;
  if (receipt !== undefined) {
    const result = (Array.isArray(receipt) ? receipt[0] : receipt) as { numUpdatedRows?: bigint; numAffectedRows?: bigint } | undefined;
    if (!result || Number(result.numUpdatedRows ?? result.numAffectedRows ?? 0) === 0) return;
  }
  const fields = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, v]) =>
      !["id", "created_at", "updated_at"].includes(key) &&
      (v === null || ["string", "number", "boolean"].includes(typeof v))));
  };
  const [module, entityType] = kind.split(":");
  if (!module || !entityType) throw new Error("A repair names its record kind.");
  const changed = fields(after);
  const old = Object.fromEntries(Object.entries(fields(before)).filter(([key]) => key in changed));
  // The repair is done by now: a reason that cannot be written down never undoes or stops it.
  try {
    await platform().activity.explain({
      orgId, ref: { module, entityType, entityId: id }, said: rule,
      because: { rule, saw: { before: old, after: changed }, ledTo: ["Saved the corrected values on this record."], about: [...new Set([...(after && typeof after === "object" ? Object.keys(after).filter((key) => !["id", "created_at", "updated_at"].includes(key)) : []), ...(about ?? [])])], subject: `repair:${rule}` },
    });
  } catch (err) {
    console.error(`[repair] the reason for ${kind} ${id} was not kept:`, err instanceof Error ? err.message : "unknown failure");
  }
}
