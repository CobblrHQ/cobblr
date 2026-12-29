// Hand-rolled SQL migration runner. Three migration sets eventually
// share this code:
//
//   migrations/platform/     run once on cobblr_meta
//   migrations/tenant-base/  run on each new tenant DB at provision
//   modules/<m>/migrations/  run on a tenant DB when module <m> enables
//
// Each runner instance is scoped to one DB connection — pass in the
// Pool you want migrations to run against. Tracking lives in a
// `migrations` table inside that same DB so a failure of one tenant's
// migration set never blocks the others.
//
// Files are plain .sql, named `<timestamp>-<NNN>-<slug>.sql`. They run
// alphabetically; that's the source of truth for order. Each runs in
// its own transaction — partial application can't happen.
//
// Stored row name = `<scope>::<filename>` so two scopes' migrations
// with the same filename (very common — every module has its own
// 0001_init.sql) coexist in one tenant DB's migrations table.
//
// CONCURRENCY: more than one api process can boot against the same DB at the
// same time (the canary channel, a rolling promote, a box reboot bringing every
// container up at once). The whole run is therefore serialised behind a
// per-(database, scope) advisory lock — see acquireScopeLock.
//
// A RENUMBERED MIGRATION IS THE SAME MIGRATION (#6703). A branch applied `0060_large_format.sql` to the shared
// A6 dev rig; main shipped it as `0062_large_format.sql`, so 112 workspaces failed it on every sync with
// "relation already exists" and every later digifab migration waited behind it. When a pending file fails, and
// the ledger holds the same slug under another ordinal that this build does not ship (renumberedTwin), and the
// twin's recorded checksum does not say the content differs, the twin's row is renamed to this file: recorded,
// not re-run. Every row now carries its file's checksum, so a twin with different content is named, never
// adopted. Merged migrations are never renumbered, so this fires only where a branch's build ran.

import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { likeEscape } from "@cobblr/platform-contract";
import { findBreakingChanges, hasContractMarker } from "./migration-shape.js";

export interface MigrationRunOptions {
  /** Pool pointing at the target DB. */
  pool: Pool;
  /** Absolute path to the directory containing the .sql files. */
  directory: string;
  /** Human label for log lines AND the namespace key in the tracker
   *  table — distinct scopes must use distinct strings or migrations
   *  with identical filenames will collide. */
  scope: string;
  /** Name of another deployment that shares this database and is expected to be
   *  AHEAD of this build (the canary channel). Defaults to
   *  `COBBLR_SHARED_DB_PEER`, so a NEW call site is correct because it exists —
   *  there is nothing to remember to pass, and a forgotten one cannot bring the
   *  false alarm back. Pass explicitly only to override (the tests do).
   *  See describeUnknownMigrations. */
  sharedDbPeer?: string | undefined;
}

export interface MigrationResult {
  /** What THIS run applied, in order. */
  applied: string[];
  alreadyApplied: number;
  /** The ledger after this run: how many names it holds for the scope, and
   *  the one that sorts last. The meta-side marker records THESE, not "the
   *  last file this run applied": a run that applies a file sorting before
   *  the module's newest would otherwise leave a marker that reads as behind
   *  forever (#2944). */
  total: number;
  latest: string | null;
  /** Every migration applied in this scope, and on this build's disk, that an
   *  OLDER api could not survive, whether this run applied it or an earlier
   *  one did (#7148): a run that committed a contract migration and died
   *  before the platform marker was written, or a pre-pass whose result was
   *  not kept, must not leave the next run unable to say so. A declared
   *  contract migration (`-- PHASE: contract`) that drops, renames, retypes
   *  or constrains (migration-shape.ts). Recorded beside the marker so an
   *  older api sharing the database can tell a harmless newer build from one
   *  that changed what it reads. Only DECLARED ones: lint:migration-additive
   *  refuses every other breaking file except four grandfathered ones that
   *  predate every api still deployed, so those can never be ahead of anyone,
   *  and naming them would make a workspace born today differ from one that
   *  applied them before this was recorded. */
  breaking: string[];
}

/** A migration file's name without its ordinal: `0062_large_format.sql` → `large_format.sql`,
 *  `20261016-226-person-time-zone.sql` → `person-time-zone.sql`. */
export function migrationSlug(file: string): string {
  return file.replace(/^\d{8}-\d+-/, "").replace(/^\d+_/, "");
}

/** The applied file a pending one is a renumbering of: an applied name this build does not ship (`unknown`),
 *  with the same slug and another name. Null when there is none, or more than one could be it. */
export function renumberedTwin(file: string, unknown: readonly string[]): string | null {
  const slug = migrationSlug(file);
  const twins = unknown.filter((u) => u !== file && migrationSlug(u) === slug);
  return twins.length === 1 ? twins[0]! : null;
}

const checksumOf = (sql: string): string => createHash("sha256").update(sql).digest("hex");

function storedName(scope: string, file: string): string {
  return `${scope}::${file}`;
}

/** Namespace for every advisory lock this file takes, so a key can never
 *  collide with an unrelated one elsewhere in the codebase. */
const MIGRATION_LOCK_NAMESPACE = 0x0c0b;

/** Stable 31-bit key from a scope name (FNV-1a). Postgres's two-arg
 *  `pg_advisory_lock(int4, int4)` wants a signed int, so mask to 31 bits. */
export function scopeLockKey(scope: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < scope.length; i++) {
    h ^= scope.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h & 0x7fffffff;
}

/**
 * Serialise the whole run for this (database, scope).
 *
 * WHY THE WHOLE RUN, AND WHY BEFORE THE BOOTSTRAP: two processes that both read
 * `pending` before either commits will both try to apply the same file. The
 * files are not idempotent (`ALTER TABLE ... ADD COLUMN` without IF NOT EXISTS
 * is the norm), so the loser dies on "column already exists", `runMigrations`
 * throws, and boot() has no catch — the container crashloops until the winner's
 * work makes the file non-pending. `create table if not exists migrations` races
 * too: concurrent execution can fail on a duplicate-key error in the system
 * catalogs. So the lock covers the bootstrap, the read AND the apply loop, and
 * the loser re-reads `applied` only after the winner has committed.
 *
 * Advisory locks are scoped to one DATABASE, and each tenant has its own, so
 * tenants never queue behind each other.
 */
async function acquireScopeLock(client: PoolClient, scope: string): Promise<void> {
  await client.query("select pg_advisory_lock($1, $2)", [
    MIGRATION_LOCK_NAMESPACE,
    scopeLockKey(scope),
  ]);
}

async function releaseScopeLock(client: PoolClient, scope: string): Promise<void> {
  // Best-effort: a dropped connection releases session locks on its own, so a
  // failure here must never mask the original error.
  try {
    await client.query("select pg_advisory_unlock($1, $2)", [
      MIGRATION_LOCK_NAMESPACE,
      scopeLockKey(scope),
    ]);
  } catch {
    /* connection already gone — Postgres has released it for us */
  }
}

export interface UnknownMigrationReport {
  level: "error" | "info";
  message: string;
}

/**
 * How to report migrations the DB has applied but this build does not ship.
 *
 * Two very different situations produce the identical symptom:
 *
 *  1. A genuine DOWNGRADE — someone rolled an image back onto a newer schema.
 *     Unsupported, and it must stay loud.
 *  2. The canary channel — a main-tracking api deliberately shares this
 *     database and is expected to be ahead. See
 *     docs/design-decisions/canary-channel.md.
 *
 * Before this split, (2) logged (1)'s message on every boot of the pinned api.
 * A permanent false alarm is worse than no alarm: it trains everyone to scroll
 * past the line that is supposed to catch a real downgrade. `COBBLR_SHARED_DB_PEER`
 * names the channel that is allowed to be ahead, and is set ONLY on the stack
 * that is deliberately behind one.
 */
export function describeUnknownMigrations(
  scope: string,
  unknown: string[],
  sharedDbPeer: string | undefined,
): UnknownMigrationReport | null {
  if (unknown.length === 0) return null;
  const sample = `${unknown.slice(0, 3).join(", ")}${unknown.length > 3 ? ", …" : ""}`;
  const peer = sharedDbPeer?.trim();
  if (peer) {
    return {
      level: "info",
      message:
        `[migrate:${scope}] ${unknown.length} migration(s) applied by '${peer}', which shares this ` +
        `database and tracks a newer build (${sample}). Expected — this stack is pinned and '${peer}' is not. ` +
        `Migrations are additive by policy (lint:migration-additive), so this build reads the schema fine. ` +
        `See docs/design-decisions/canary-channel.md.`,
    };
  }
  return {
    level: "error",
    message:
      `[migrate:${scope}] ⚠ DOWNGRADE DETECTED — the database has ${unknown.length} applied ` +
      `migration(s) this build does not ship (${sample}). ` +
      `An older api image is running against a newer schema. This is unsupported: ` +
      `roll the image forward, or restore the DB from a backup taken before the newer image ran. ` +
      `See docs/operations/PRODUCTION_DEPLOY.md ("No downgrades").`,
  };
}

/** Applied files whose content on disk is not what was applied: a shipped file
 *  edited in a hotfix leaves existing workspaces on the old schema and new ones
 *  on the edited one, with no line saying so (DATA-27). Pure. */
export function driftedFiles(files: readonly string[], applied: ReadonlyMap<string, string | null>, onDisk: (file: string) => string): string[] {
  return files.filter((f) => {
    const was = applied.get(f);
    return typeof was === "string" && was !== onDisk(f);
  });
}

/** Each drifted file with how many scopes (a workspace's module is one) hold it
 *  as applied, in this process. Read by /healthz; a boot never refuses over it. */
const drift = new Map<string, { file: string; scopes: Set<string> }>();
const diskChecksums = new Map<string, string>();

export function migrationDrift(): Array<{ file: string; scopes: number }> {
  return [...drift.values()].map((d) => ({ file: d.file, scopes: d.scopes.size }));
}

/** Compare each applied file's recorded checksum with the file on disk. Each file is read once per process. */
async function noteDrift(directory: string, scope: string, files: string[], appliedRows: Map<string, string | null>): Promise<void> {
  for (const f of files) {
    const was = appliedRows.get(f);
    if (typeof was !== "string") continue;
    const key = join(directory, f);
    if (!diskChecksums.has(key)) diskChecksums.set(key, checksumOf(await readFile(key, "utf8")));
  }
  for (const f of driftedFiles(files, appliedRows, (file) => diskChecksums.get(join(directory, file)) ?? "")) {
    const key = join(directory, f);
    let d = drift.get(key);
    if (!d) {
      d = { file: key, scopes: new Set() };
      drift.set(key, d);
      console.error(`[migrate:${scope}] ${f} was changed after it was applied: workspaces that ran it hold the old schema, new ones get this one. Fix forward with a new migration; the file is not re-run.`);
    }
    d.scopes.add(scope);
  }
}

export async function runMigrations(opts: MigrationRunOptions): Promise<MigrationResult> {
  const { pool, directory, scope, sharedDbPeer } = opts;

  const client = await pool.connect();
  // A checked-out client is NOT covered by the pool's 'error' listener - that
  // only hears idle clients. This loop holds the client across `await readFile`
  // gaps between queries, and a backend killed in such a gap (a parallel
  // teardown DROPping this very tenant mid-enable) emits 'error' on the CLIENT
  // with no query to reject into. Unlistened, that event killed the whole api
  // (CI, 2026-08-31: "Emitted 'error' event on Client instance" straight out of
  // this loop's log lines). The listener now rides on EVERY client the pool
  // hands out, attached in guardPoolClients at the pool, so this loop no longer
  // guards its own: the death becomes a log line and the next query rejects
  // into the ordinary error path below, here and everywhere else.
  try {
    await acquireScopeLock(client, scope);
    try {
      await bootstrapTrackerTable(client);
      const appliedRows = await fetchApplied(client, scope);
      const applied = new Set(appliedRows.keys());
      const files = await listMigrationFiles(directory);
      const pending = files.filter((f) => !applied.has(f));
      await noteDrift(directory, scope, files.filter((f) => applied.has(f)), appliedRows);

      // The DB has applied migrations this build has never heard of. Warn,
      // don't crash: crashing would turn every emergency image rollback into
      // an outage. See describeUnknownMigrations for why the level varies.
      const onDisk = new Set(files);
      const unknown = [...applied].filter((f) => !onDisk.has(f));
      // `||`, not `??` — compose passes ${VAR:-} as an EMPTY STRING, and `??`
      // would accept "" as a real value and silence the downgrade alarm (§14.6).
      // NB: read via process.env rather than importing the validating `env`
      // module, which would make this low-level runner un-importable (and so
      // untestable) outside a full production environment.
      const peer = sharedDbPeer || process.env.COBBLR_SHARED_DB_PEER || undefined;
      const report = describeUnknownMigrations(scope, unknown, peer);
      if (report?.level === "error") console.error(report.message);
      else if (report) console.log(report.message);

      const justRan: string[] = [];
      const breaking: string[] = [];
      const renamed = new Set<string>();
      for (const file of pending) {
        const sql = await readFile(join(directory, file), "utf8");
        console.log(`[migrate:${scope}] applying ${file}`);
        try {
          await applyOne(client, scope, file, sql);
        } catch (err) {
          // Only "it is already there" is evidence of a twin: any other failure is the file's own.
          const twin = /already exists/i.test((err as Error).message) ? renumberedTwin(file, unknown.filter((u) => !renamed.has(u))) : null;
          if (!twin) throw err;
          const was = appliedRows.get(twin);
          if (was && was !== checksumOf(sql)) {
            throw new Error(`${(err as Error).message} (the ledger holds ${twin}, the same name under another number, with different content: not adopted)`);
          }
          await client.query("update migrations set name = $1, checksum = $2 where name = $3", [storedName(scope, file), checksumOf(sql), storedName(scope, twin)]);
          renamed.add(twin);
          console.log(`[migrate:${scope}] ${file} is ${twin} renumbered: recorded under its new name, not re-run`);
        }
        justRan.push(file);
        if (isBreaking(sql)) breaking.push(file);
      }
      // And what earlier runs applied, which this run's caller may be the
      // first to record.
      for (const file of files) {
        if (!applied.has(file) || renamed.has(file)) continue;
        if (await appliedFileBreaks(directory, file, appliedRows.get(file) ?? null)) breaking.push(file);
      }
      breaking.sort();

      const all = [...[...applied].filter((f) => !renamed.has(f)), ...justRan].sort();
      return { applied: justRan, alreadyApplied: applied.size, total: all.length, latest: all.length ? all[all.length - 1]! : null, breaking };
    } finally {
      await releaseScopeLock(client, scope);
    }
  } finally {
    // Detach before release: a pooled client keeps its listeners, and every
    // checkout re-attaching would stack one more copy per migration run.
    client.release();
  }
}

function isBreaking(sql: string): boolean {
  return hasContractMarker(sql) && findBreakingChanges(sql).length > 0;
}

/** Whether an applied file breaks an older api, remembered by its content's
 *  checksum (or, for a ledger row older than checksums, its path): a merged
 *  migration never changes, so a settled ledger reads each file once per
 *  process, not once per workspace per boot. */
const appliedBreaks = new Map<string, boolean>();
async function appliedFileBreaks(directory: string, file: string, checksum: string | null): Promise<boolean> {
  const key = checksum ?? `path:${join(directory, file)}`;
  const known = appliedBreaks.get(key);
  if (known !== undefined) return known;
  const verdict = isBreaking(await readFile(join(directory, file), "utf8"));
  appliedBreaks.set(key, verdict);
  return verdict;
}

async function bootstrapTrackerTable(client: PoolClient) {
  // Idempotent — same DDL whether the tenant DB is fresh or already
  // has the table from a prior boot.
  await client.query(`
    create table if not exists migrations (
      id            serial primary key,
      name          text not null unique,
      applied_at    timestamptz not null default now()
    )
  `);
  // The checksum of each applied file (#6703), added to ledgers that predate it. Asked first, so a ledger that
  // has it takes no ALTER, and no lock, on every run of every scope.
  const has = await client.query("select 1 from information_schema.columns where table_name = 'migrations' and column_name = 'checksum' and table_schema = current_schema()");
  if (!has.rowCount) await client.query("alter table migrations add column if not exists checksum text");
}

/** Each applied file of the scope, with its checksum (null for a row older than checksums). */
async function fetchApplied(client: PoolClient, scope: string): Promise<Map<string, string | null>> {
  const prefix = `${scope}::`;
  const res = await client.query<{ name: string; checksum: string | null }>(
    "select name, checksum from migrations where name like $1 order by id",
    [`${likeEscape(prefix)}%`],
  );
  return new Map(res.rows.map((r) => [r.name.slice(prefix.length), r.checksum]));
}

async function listMigrationFiles(dir: string): Promise<string[]> {
  // Don't swallow readdir errors — a missing migrations directory
  // is a configuration bug worth surfacing immediately rather than
  // silently treating as "zero migrations". The caller can catch
  // ENOENT explicitly if it ever wants the empty-set behaviour.
  const all = await readdir(dir);
  return all.filter((f) => f.endsWith(".sql")).sort();
}

async function applyOne(client: PoolClient, scope: string, file: string, sql: string) {
  await client.query("begin");
  try {
    await client.query(sql);
    await client.query("insert into migrations(name, checksum) values ($1, $2)", [storedName(scope, file), checksumOf(sql)]);
    await client.query("commit");
  } catch (err) {
    await client.query("rollback");
    throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
  }
}
