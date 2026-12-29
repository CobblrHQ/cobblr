// Drop the workspaces their owners asked to delete, once the grace period is
// over. The request is POST /orgs/:slug/deletion (routes/orgs.ts), which stamps
// `orgs.deletion_due_at`; until that day the workspace works as before, every
// member is shown the date, and an owner can keep it, which clears the stamp.
//
// Before each drop it takes the workspace's final backup
// (workspace-final-export.ts), which every owner can download from their
// account for 30 days. No backup, no drop: a workspace whose backup failed is
// left as it is and tried again next sweep, so nothing is ever gone without a
// copy. The same sweep removes the kept backups whose time is up.
//
// It deletes, so it is careful in the same ways the trial reaper is:
//   - only a workspace with a due date in the past is a candidate, and the
//     pure filter re-checks that whatever the query returned;
//   - one process at a time (runExclusive), because two apis against one
//     database (the canary channel, a rolling deploy) must not race a drop;
//   - a cap per sweep: more due than that at once means a bad clock or a bad
//     migration, not a normal day, so the sweep deletes nothing and says so.
//
// COBBLR_WORKSPACE_DELETE_REAP=off stops it (for an operator restoring a
// database that is days old, whose due dates are suddenly in the past).
//
// meta and hardDeleteOrg are imported lazily: importing ../db/meta.js checks
// the environment and exits without it, which would take down a unit test
// that only wants the pure helpers.

import { runExclusive, runSerialised } from "./exclusive.js";

import { countOf } from "@cobblr/platform-contract/plural";
/** Days between asking and the drop, fail-safe: a missing or non-numeric
 *  value is 14, never NaN (a NaN due date would be never, or now). Pure. */
export function deletionGraceDays(env: NodeJS.ProcessEnv = process.env): number {
  const g = Number(env.COBBLR_WORKSPACE_DELETE_GRACE_DAYS);
  return Number.isFinite(g) && g >= 0 ? g : 14;
}

/** Hourly, fail-safe: a value under a minute or not a number is an hour, never
 *  a hot loop of a destructive sweep. Pure. */
export function deletionReapIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const i = Number(env.COBBLR_WORKSPACE_DELETE_REAP_INTERVAL_MS);
  return Number.isFinite(i) && i >= 60_000 ? i : 3_600_000;
}

/** At most this many drops in one sweep; more due at once and the sweep drops
 *  nothing. 0 means no cap. Fail-safe to 10. Pure. */
export function deletionReapMax(env: NodeJS.ProcessEnv = process.env): number {
  const m = Number(env.COBBLR_WORKSPACE_DELETE_REAP_MAX);
  return Number.isFinite(m) && m >= 0 ? m : 10;
}

/** The most a fleet-scaled cap ever reaches. 1% of a very large server is a
 *  great many people's data in one sweep; past this an operator raises
 *  COBBLR_WORKSPACE_DELETE_REAP_MAX on purpose, for one sweep. */
export const SCALED_CAP_CEILING = 100;

/** The cap grows with the fleet: at least 1% of the workspaces (never above
 *  SCALED_CAP_CEILING unless `base` is), never under `base`. 11 workspaces
 *  falling due together is an ordinary day at 10,000 (or after a day's
 *  outage), and a fixed 10 refused every later sweep too. A cap of 0 stays
 *  "no cap". An unreadable fleet size is no growth. Pure. */
export function scaledDeletionCap(base: number, fleetSize: number): number {
  if (base === 0) return 0;
  const n = Number.isFinite(fleetSize) ? Math.max(0, fleetSize) : 0;
  return Math.max(base, Math.min(Math.ceil(n * 0.01), SCALED_CAP_CEILING));
}

/** How far this server's clock may sit from the database's before the sweep
 *  distrusts its own idea of "due". */
export const CLOCK_SKEW_MS = 5 * 60_000;

export interface DeletionCandidate {
  id: string;
  slug: string;
  deletion_due_at: Date | string | null;
}

/** The workspaces whose day has come. A null or unreadable date is never due. Pure. */
export function dueForDeletion(orgs: DeletionCandidate[], nowMs: number): DeletionCandidate[] {
  return orgs.filter((o) => {
    if (o.deletion_due_at == null) return false;
    const t = new Date(o.deletion_due_at).getTime();
    return Number.isFinite(t) && t <= nowMs;
  });
}

export interface DeletionReapDeps {
  listCandidates?: () => Promise<DeletionCandidate[]>;
  /** Workspaces whose delete began and did not finish (`orgs.dropping_at`). */
  listDropping?: () => Promise<Array<{ id: string; slug: string }>>;
  /** Whether the workspace's database is still there. */
  databaseExists?: (orgId: string) => Promise<boolean>;
  /** Just before a drop: stamps the workspace as being deleted if it is STILL
   *  due (or still mid-delete) by the database's clock, and says whether it did.
   *  An owner who kept the workspace while its backup was being taken makes
   *  this false and nothing is dropped. */
  claim?: (orgId: string, kind: "due" | "dropping") => Promise<boolean>;
  /** The final backup; throws unless it landed. */
  exportOrg?: (orgId: string) => Promise<unknown>;
  deleteOrg?: (orgId: string) => Promise<void>;
  now?: number;
  max?: number;
  /** How many workspaces there are, for the cap. */
  fleetSize?: () => Promise<number>;
  /** The database's own clock, to tell a wrong server clock from a real backlog. */
  databaseNow?: () => Promise<number>;
  /** Tell the operators; called when a sweep refuses. */
  alarm?: (subject: string, text: string) => Promise<void>;
}

export interface DeletionReapResult {
  due: number;
  deleted: string[];
  /** Deletes that had begun and died part way, finished this sweep. */
  finished: string[];
  /** Due, but kept this sweep because the final backup did not land. */
  kept: string[];
  /** Due when the sweep began, no longer by the time of the drop: kept by its owner meanwhile. */
  cancelled: string[];
  /** Set when the cap refused the whole sweep. */
  refused?: string;
}

async function defaultCandidates(): Promise<DeletionCandidate[]> {
  const { meta } = await import("../db/meta.js");
  return meta
    .selectFrom("orgs")
    .select(["id", "slug", "deletion_due_at"])
    .where("deletion_due_at", "is not", null)
    .where("deletion_due_at", "<=", new Date())
    .execute();
}

/** How old a begun delete's stamp is before the reaper takes it for one that
 *  died: a delete running now takes seconds, and two at once would race. */
export const DROPPING_STALE_MS = 10 * 60_000;

async function defaultDropping(): Promise<Array<{ id: string; slug: string }>> {
  const { meta } = await import("../db/meta.js");
  return meta
    .selectFrom("orgs")
    .select(["id", "slug"])
    .where("dropping_at", "is not", null)
    .where("dropping_at", "<", new Date(Date.now() - DROPPING_STALE_MS))
    .execute();
}

async function defaultDatabaseExists(orgId: string): Promise<boolean> {
  const { meta } = await import("../db/meta.js");
  const { sql } = await import("kysely");
  const row = await meta.selectFrom("orgs").select("db_name").where("id", "=", orgId).executeTakeFirst();
  if (!row?.db_name) return false;
  const { rows } = await sql<{ there: boolean }>`select exists (select 1 from pg_database where datname = ${row.db_name}) as there`.execute(meta);
  return !!rows[0]?.there;
}

async function defaultClaim(orgId: string, kind: "due" | "dropping"): Promise<boolean> {
  const { meta } = await import("../db/meta.js");
  const { sql } = await import("kysely");
  const still = kind === "due" ? sql`deletion_due_at is not null and deletion_due_at <= now()` : sql`dropping_at is not null`;
  return runSerialised(`workspace-backup:${orgId}`, async () => {
    const { rows } = await sql<{ id: string }>`update orgs set dropping_at = coalesce(dropping_at, now()) where id = ${orgId} and ${still} returning id`.execute(meta);
    return rows.length === 1;
  });
}

async function defaultFleetSize(): Promise<number> {
  const { meta } = await import("../db/meta.js");
  const r = await meta.selectFrom("orgs").select(meta.fn.countAll<string>().as("n")).executeTakeFirst();
  return Number(r?.n ?? 0);
}

async function defaultDatabaseNow(): Promise<number> {
  const { meta } = await import("../db/meta.js");
  const { sql } = await import("kysely");
  const { rows } = await sql<{ t: Date }>`select now() as t`.execute(meta);
  return new Date(rows[0]!.t).getTime();
}

// One alarm a day for the same refusal: the sweep is hourly, the operator is told once.
let lastAlarmAt = 0;
async function defaultAlarm(subject: string, text: string): Promise<void> {
  if (Date.now() - lastAlarmAt < 24 * 3_600_000) return;
  lastAlarmAt = Date.now();
  const { notifyOperators } = await import("./operator-alert.js");
  await notifyOperators({ subject, text });
}

export async function reapRequestedDeletions(deps: DeletionReapDeps = {}): Promise<DeletionReapResult> {
  const now = deps.now ?? Date.now();
  const alarm = deps.alarm ?? defaultAlarm;
  const tell = async (refused: string) => {
    console.error(`[reap-deletions] ${refused}`);
    await alarm("Workspace deletions are paused", refused).catch((err) => console.error("[reap-deletions] the alarm failed:", (err as Error).message));
  };
  // The sweep's idea of "due" is this server's clock. A clock that is wrong
  // makes every date look past, so it is compared with the database's own.
  // A clock that cannot be read is not a clock that agrees: nothing is deleted.
  const dbNow = await (deps.databaseNow ?? defaultDatabaseNow)().catch(() => null);
  if (dbNow === null || !Number.isFinite(dbNow) || Math.abs(dbNow - now) > CLOCK_SKEW_MS) {
    const refused = dbNow === null || !Number.isFinite(dbNow)
      ? "the database's clock could not be read; nothing was deleted this sweep."
      : `this server's clock is ${Math.round(Math.abs(dbNow - now) / 60_000)} minutes away from the database's; nothing was deleted until they agree.`;
    await tell(refused);
    return { due: 0, deleted: [], finished: [], kept: [], cancelled: [], refused };
  }
  const due = dueForDeletion(await (deps.listCandidates ?? defaultCandidates)(), now);
  const dropping = await (deps.listDropping ?? defaultDropping)();
  const base = deps.max ?? deletionReapMax();
  const max = base > 0 && (due.length > base || dropping.length > base) ? scaledDeletionCap(base, await (deps.fleetSize ?? defaultFleetSize)()) : base;
  if (max > 0 && (due.length > max || dropping.length > max)) {
    const refused = due.length > max
      ? `${countOf(due.length, "workspace")} are due at once, over the cap of ${max} (1% of the workspaces, at least ${base}); nothing was deleted. The clock agrees with the database's, so check the deletion_due_at stamps, then raise COBBLR_WORKSPACE_DELETE_REAP_MAX for one sweep if they are right.`
      : `${countOf(dropping.length, "workspace")} have a delete that began and did not finish, over the cap of ${max}; nothing was deleted. Check orgs.dropping_at, then raise COBBLR_WORKSPACE_DELETE_REAP_MAX for one sweep if they are right.`;
    await tell(refused);
    return { due: due.length, deleted: [], finished: [], kept: [], cancelled: [], refused };
  }
  const drop =
    deps.deleteOrg ??
    (async (orgId: string) => {
      const { hardDeleteOrg } = await import("./delete-org.js");
      await hardDeleteOrg(orgId);
    });
  const exportOrg =
    deps.exportOrg ??
    (async (orgId: string) => {
      const { takeFinalExport } = await import("./workspace-final-export.js");
      return takeFinalExport(orgId);
    });
  const claim = deps.claim ?? (deps.deleteOrg ? async () => true : defaultClaim);
  const deleted: string[] = [];
  const finished: string[] = [];
  const kept: string[] = [];
  const cancelled: string[] = [];
  // A delete that began is finished. Its database already gone, there is
  // nothing to back up, and asking a backup of it could only fail and keep a
  // workspace nobody can open, every sweep, for good (#9071). Still there,
  // the delete died before the drop: the workspace's data goes only with the
  // same final backup every deletion takes, and is kept when that fails.
  const exists = deps.databaseExists ?? defaultDatabaseExists;
  for (const o of dropping) {
    try {
      if (await exists(o.id)) await exportOrg(o.id);
    } catch (err) {
      kept.push(o.id);
      console.error(`[reap-deletions] workspace ${o.slug} (${o.id}) kept: its delete began before its database went, and its final backup did not land (${(err as Error).message})`);
      continue;
    }
    try {
      if (!(await claim(o.id, "dropping"))) {
        cancelled.push(o.id);
        continue;
      }
      await drop(o.id);
      finished.push(o.id);
      console.log(`[reap-deletions] finished deleting workspace ${o.slug} (${o.id}): its delete had begun and stopped part way`);
    } catch (err) {
      console.error(`[reap-deletions] workspace ${o.slug} (${o.id}) began deleting and still could not finish: ${(err as Error).message}`);
    }
  }
  const finishing = new Set(dropping.map((o) => o.id));
  for (const o of due) {
    if (finishing.has(o.id)) continue;
    try {
      await exportOrg(o.id);
    } catch (err) {
      kept.push(o.id);
      console.error(
        `[reap-deletions] workspace ${o.slug} (${o.id}) kept: its final backup did not land, so it is not dropped (${(err as Error).message})`,
      );
      continue;
    }
    try {
      if (!(await claim(o.id, "due"))) {
        cancelled.push(o.id);
        console.log(`[reap-deletions] workspace ${o.slug} (${o.id}) was kept by its owner while its final backup was taken; not dropped`);
        continue;
      }
      await drop(o.id);
      deleted.push(o.id);
      console.log(`[reap-deletions] deleted workspace ${o.slug} (${o.id}), due ${new Date(o.deletion_due_at!).toISOString()}`);
    } catch (err) {
      console.error(`[reap-deletions] workspace ${o.slug} (${o.id}) not deleted: ${(err as Error).message}`);
    }
  }
  return { due: due.length, deleted, finished, kept, cancelled };
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startDeletionReaper(): void {
  if (String(process.env.COBBLR_WORKSPACE_DELETE_REAP ?? "").trim().toLowerCase() === "off") {
    console.log("[reap-deletions] off (COBBLR_WORKSPACE_DELETE_REAP=off): workspaces past their deletion date are kept");
    return;
  }
  if (timer) return;
  const run = () =>
    // SKIP-IF-BUSY OK: a timer tick; the holder reaps, the next tick finds what is still due
    runExclusive("platform.reap-deletions", async () => {
      await reapRequestedDeletions();
      const { expireFinalExports } = await import("./workspace-final-export.js");
      await expireFinalExports();
    }).catch((err) => console.error("[reap-deletions] sweep failed:", (err as Error).message));
  void run();
  timer = setInterval(run, deletionReapIntervalMs());
}

export async function keepRequestedWorkspace(orgId: string): Promise<boolean> {
  const { meta } = await import("../db/meta.js");
  const kept = await meta.updateTable("orgs")
    .set({ deletion_requested_at: null, deletion_requested_by: null, deletion_due_at: null, updated_at: new Date() })
    .where("id", "=", orgId).where("dropping_at", "is", null)
    .returning("id").executeTakeFirst();
  return !!kept;
}
