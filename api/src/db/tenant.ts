// Per-tenant connection pool cache + Kysely factory. One Pool +
// Kysely instance per org id, opened lazily on first use, kept
// process-wide.
//
// At scale, this is where PgBouncer slots in: replace the per-tenant
// Pool with a single connection through PgBouncer that switches its
// authenticated role per request. For Phase 0 we just hold N pools.

import { Kysely, PostgresDialect } from "kysely";
import { sweepGate } from "./sweep-gate.js";
import type { Pool } from "pg";
import { env } from "../env.js";
import { meta } from "./meta.js";
import { decryptCreds } from "./crypto.js";
import type { TenantDB } from "./tenant-schema.js";
import { mayFastClose } from "./pool-release-rule.js";
import { createPool } from "./client-error-guard.js";
import { appliedBudget, IDLE_RELEASE_MS } from "./connection-budget.js";
import { markPersonServed, personServedRecently } from "./person-pool-idle.js";
import { poolCounts, type PoolCounts } from "./pool-stats.js";
import { readAsCurrent } from "../platform/record-access.js";
import { connectThroughEnds, createConnectionLimit, poolIsIdle } from "./tenant-connection-limit.js";

interface CachedTenant {
  pool: Pool;
  db: Kysely<TenantDB>;
}

// Cache the in-flight PROMISE, not the resolved value: two concurrent
// first-requests for the same tenant then share one open() instead of
// each constructing a Pool — otherwise the second cache.set() overwrites
// the first, orphaning its connections (a slow leak under load).
const cache = new Map<string, Promise<CachedTenant>>();

// The pools that have actually opened, by org, for the counts /healthz and
// the pool watch report (#3033). The cache above holds promises; this holds
// what resolved, and an entry leaves when its pool is ended.
const livePools = new Map<string, Pool>();

/** Every open tenant pool's counts, summed, and how many are open. */
export function tenantPoolStats(): PoolCounts & { open: number } {
  const out = { open: 0, total: 0, idle: 0, waiting: 0 };
  for (const pool of livePools.values()) {
    const c = poolCounts(pool);
    out.open++;
    out.total += c.total;
    out.idle += c.idle;
    out.waiting += c.waiting;
  }
  return out;
}

// Last time getTenantDb handed out this org's Kysely. A background sweep
// (recurrence scheduler / maintenance / scan-inbox calling releaseIdleDb)
// must NOT end a pool that was handed out moments ago: getTenantDb returns the
// Kysely, but the caller checks out a connection only when it runs its query —
// in that gap the pool looks "all idle" (totalCount === idleCount, no waiters),
// so the idle-guard alone would end it and the imminent query hits a dead pool
// ("Cannot use a pool after calling end on the pool" — a real 500, and the CI
// filament-upgrade flake). Requiring the pool to have been idle for a grace
// window before eviction — standard idle-*timeout* behaviour, not evict-on-sight
// — closes that gap (callers query within ms of getTenantDb).
const lastAccess = new Map<string, number>();
const RELEASE_GRACE_MS = Number(process.env.COBBLR_POOL_RELEASE_GRACE_MS) || 15_000;

// Monotonic per-org access counter. `lastAccess` (wall time) can collide within
// a millisecond, so identity questions — "has anyone touched this pool since MY
// access?" — use this instead. That question is what lets a cross-tenant sweep
// release the pool it just used IMMEDIATELY: the grace window exists to protect
// a caller who holds a fresh Kysely ref but hasn't checked out a connection
// yet, and any such caller would have bumped the seq.
const accessSeq = new Map<string, number>();
let seqCounter = 0;

// One pending deferred-release timer per org. Without this, a release attempt
// that lands inside the grace window was a SILENT NO-OP — and since a sweep's
// own getTenantDb is what stamps lastAccess, every sweep's release call fell in
// the window and released nothing. 251 tenants × an hourly sweep = hourly
// connection-slot exhaustion (found on staging, 2026-08-07). Deferring the
// release past the window keeps the guarantee: touched pools stay, quiet pools
// close.
const pendingRelease = new Map<string, NodeJS.Timeout>();

// When a person's request last used each workspace's pool (person-pool-idle.ts).
const personAt = new Map<string, number>();

/** A person's request is using this workspace: its pool keeps idle connections
 *  for a minute and a sweep does not end it. Never throws; a pool that is not
 *  open yet is marked by the next call. */
export function notePersonServed(orgId: string): void {
  personAt.set(orgId, Date.now());
  const entry = cache.get(orgId);
  if (entry) void entry.then(({ pool }) => markPersonServed(pool), () => {});
}

// How many times THIS pool generation has been handed out (reset when the pool
// is opened). The seq answers "did anyone access after me?"; it cannot answer
// "was anyone already using it before me?" — and that second question is the
// one that matters, because a caller handed the Kysely BEFORE a sweep has not
// checked out a connection yet and so looks perfectly idle to every guard here.
// A sweep that opened the pool itself is the only caller that can prove nobody
// else is mid-flight on it.
const handouts = new Map<string, number>();

// The fast-close rule lives in pool-release-rule.ts (pure + unit-tested).

// Orgs whose deletion is in progress. A delete closes the cached pool and then
// terminates every backend of the tenant database before dropping it; a request
// for the same org landing in that window used to open a NEW pool (the cache
// entry was already gone) whose first connection met the terminate mid-
// handshake. getTenantDb refuses the org while this holds, so nothing opens a
// connection to a database that is about to go away, and the request answers
// with a sentence instead of a dead socket.
const deleting = new Set<string>();

export function workspaceIsDeleting(orgId: string): boolean {
  return deleting.has(orgId);
}

export class WorkspaceDeletingError extends Error {
  readonly code = "workspace_deleting";
  constructor(orgId: string) {
    super(`Workspace ${orgId} is being deleted`);
    this.name = "WorkspaceDeletingError";
  }
}

/** Run `fn` with the org marked as deleting: no new tenant pool opens for it
 *  and the shim's re-acquire refuses too. Cleared when `fn` settles, so a
 *  delete that failed leaves the workspace reachable again. */
export async function withTenantDeleting<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  deleting.add(orgId);
  try {
    return await fn();
  } finally {
    deleting.delete(orgId);
  }
}

// Upper bound on cached tenant pools. Each pool holds up to `max` connections
// (5), so total tenant connections stay ≈ MAX_TENANT_POOLS × 5. WITHOUT this the
// cache is unbounded: a workload that touches many orgs (the CI suite hits ~174
// pooled orgs across 8 forks) accumulates one pool per org — hundreds of
// connections — and exhausts Postgres ("remaining connection slots are reserved
// for non-replication superuser connections"). That surfaces as intermittent 503s
// and, because whichever test is mid-flight when the api starts refusing
// connections fails, as "random" test flakes on a DIFFERENT test each run. When
// the cache goes over the cap we release the least-recently-used IDLE pools (they
// reopen lazily on next access). Default 50 (≈250 conns) is safe under the CI
// box's max_connections=400 and never triggers on a small prod (few active orgs);
// tune via COBBLR_MAX_TENANT_POOLS where max_connections differs.
export const CONFIGURED_TENANT_POOLS = Math.max(4, Number(process.env.COBBLR_MAX_TENANT_POOLS) || 50);
export const TENANT_POOL_MAX = Number(process.env.COBBLR_TENANT_POOL_MAX) || 5;
let MAX_TENANT_POOLS = CONFIGURED_TENANT_POOLS;

// Orgs whose raw Pool was handed out (getTenantPool: the migration runner, the
// sandbox). Their holders call the Pool itself, not the re-acquiring shim, so
// the connection limit never ends such a pool inside the grace window.
const rawAt = new Map<string, number>();

let lastOverrunLog = 0;
// The api's workspace connections, held to its share of the server: the cap
// above bounds pools, this bounds what they hold together (tenant-connection-limit.ts).
const tenantConnections = createConnectionLimit({
  // The row policies read who is asking off the connection (platform/record-access.ts).
  onCheckout: readAsCurrent,
  limit: () => MAX_TENANT_POOLS * TENANT_POOL_MAX,
  pools: () => [...livePools.entries()].sort((a, b) => (lastAccess.get(a[0]) ?? 0) - (lastAccess.get(b[0]) ?? 0)),
  evictable: (orgId) => Date.now() - (rawAt.get(orgId) ?? 0) >= RELEASE_GRACE_MS,
  evict: (orgId) => evictTenantPool(orgId),
  // What the budget has left past its worst case, so a caller past the wait
  // never takes this api beyond its share of the server.
  overdraft: () => {
    const budget = appliedBudget();
    return budget ? Math.max(1, budget.perApi - budget.worstCase) : TENANT_POOL_MAX;
  },
  onOverrun: (open, limit) => {
    if (Date.now() - lastOverrunLog < 60_000) return;
    lastOverrunLog = Date.now();
    console.warn(`[tenant] ${open} workspace connections open at the limit of ${limit}, none free for 15 s: opening one past it`);
  },
});

/** Whether a workspace checkout is waiting for a connection, or one more
 *  workspace's pool would not fit: background work that can wait yields then. */
export function tenantConnectionsContended(): boolean {
  if (tenantConnections.waiting() > 0 || tenantPoolStats().waiting > 0) return true;
  return MAX_TENANT_POOLS * TENANT_POOL_MAX - tenantConnections.open() < TENANT_POOL_MAX;
}

/** Lower the cap to what the server can hold (connection-budget.ts, at boot). */
export function setTenantPoolCap(n: number): void {
  MAX_TENANT_POOLS = Math.max(2, Math.min(CONFIGURED_TENANT_POOLS, Math.floor(n)));
  enforceTenantPoolCap();
}

/** When the pool cache is over the cap, release the least-recently-used pools.
 *  Uses the same idle-guarded release as the background sweep, so a pool with a
 *  checked-out client or one handed out within the grace window is skipped (and
 *  reclaimed on a later call). Reopen is lazy on the next getTenantDb. */
function enforceTenantPoolCap(): void {
  const over = cache.size - MAX_TENANT_POOLS;
  if (over <= 0) return;
  const oldest = [...lastAccess.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, over);
  for (const [orgId] of oldest) void releaseIdleTenantPool(orgId);
}

interface TenantCredentials {
  user: string;
  password: string;
}

/** Pull host + port from the meta DB URL — every tenant DB lives on
 *  the same Postgres instance. The DB name + user + password come
 *  from the org row. */
function metaHostBits(): { host: string; port: number } {
  const url = new URL(env.DATABASE_URL);
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
  };
}

async function openTenant(orgId: string): Promise<CachedTenant> {
  const org = await meta
    .selectFrom("orgs")
    .select(["db_name", "db_credentials_encrypted"])
    .where("id", "=", orgId)
    .executeTakeFirst();
  if (!org) throw new Error(`Org not found: ${orgId}`);
  if (!org.db_credentials_encrypted) {
    throw new Error(`Org ${orgId} has not been provisioned yet`);
  }

  const creds = JSON.parse(decryptCreds(org.db_credentials_encrypted)) as TenantCredentials;
  const { host, port } = metaHostBits();
  // createPool: every client of this pool listens for 'error' from creation.
  // Tenant databases get DROPped during org-delete, with every backend
  // terminated first; that must be a log line on this pool, never the exit of
  // the api (the guard file carries the history).
  const pool = createPool({
    host,
    port,
    database: org.db_name,
    // Older servers still emit ordinary notifications; only an upgraded
    // connection asks native row triggers to retain their replacement.
    options: `${process.env.PGOPTIONS || ""} -c cobblr.producer_org=${orgId}`.trim(),
    user: creds.user,
    password: creds.password,
    // Per-tenant connection cap. Total tenant connections ≈ (live pools) × this.
    // Tunable so a high-parallelism env (CI: 8 vitest forks provisioning many
    // orgs at once) can shrink the FOOTPRINT rather than forever raising the
    // Postgres max_connections ceiling — a burst can transiently outrun the LRU
    // pool-cap eviction, so bounding per-pool conns is the durable lever. Default
    // 5 (prod); CI sets COBBLR_TENANT_POOL_MAX=3.
    max: TENANT_POOL_MAX,
    // A quiet workspace's pool gives its connections back (connection-budget.ts).
    min: 0,
    idleTimeoutMillis: IDLE_RELEASE_MS,
  }, `tenant-pool ${orgId}`);
  tenantConnections.gate(orgId, pool);
  // The Kysely handed to callers talks to the pool through this shim rather than
  // holding the Pool directly. If the pool it was built on has been ended (an
  // evictor, the LRU cap, or a sweep racing this caller), the shim transparently
  // re-acquires the org's LIVE pool instead of throwing "Cannot use a pool after
  // calling end on the pool" at whoever happened to be mid-flight. The guards
  // above make that race rare; this makes it harmless, which is the difference
  // between a narrower window and a closed one. Re-acquire goes through
  // getTenantDb, so the reopened pool is the CACHED one — no orphaned pools.
  const shim = {
    // Ended before or while this checkout waited (tenant-connection-limit.ts):
    // the org's live pool serves it.
    connect: () =>
      connectThroughEnds(pool, async () => {
        await getTenantDb(orgId);
        return (await cache.get(orgId))?.pool ?? pool;
      }),
    end: () => pool.end(),
  };
  const db = new Kysely<TenantDB>({
    // Kysely's postgres driver only calls connect() and end(); the shim covers
    // both. Cast because it is not a full pg.Pool.
    dialect: new PostgresDialect({ pool: shim as unknown as Pool }),
  });
  livePools.set(orgId, pool);
  return { pool, db };
}

/** What a workspace waits for before its database is handed out: its
 *  migrations, when the boot walk ran out of time before reaching it (#8921).
 *  Registered by the module layer (modules/enable.ts); null means go ahead. */
type TenantOpenGate = (orgId: string) => Promise<void> | null;
let openGate: TenantOpenGate | null = null;
export function setTenantOpenGate(gate: TenantOpenGate | null): void {
  openGate = gate;
}

/** What a workspace still waits for before it is handed out, starting it now
 *  if it has not started, or null when nothing. A request asks this first and
 *  answers "updating" rather than wait out a migration. */
export function tenantOpenWait(orgId: string): Promise<void> | null {
  return openGate?.(orgId) ?? null;
}

export async function getTenantDb(orgId: string): Promise<Kysely<TenantDB>> {
  if (deleting.has(orgId)) throw new WorkspaceDeletingError(orgId);
  const wait = openGate?.(orgId);
  if (wait) await wait;
  // Stamp BEFORE the await: the grace window must cover from the moment we
  // commit to handing out this pool, not from when the promise resolves.
  lastAccess.set(orgId, Date.now());
  accessSeq.set(orgId, ++seqCounter);
  let entry = cache.get(orgId);
  if (!entry) {
    handouts.set(orgId, 0); // new pool generation — this caller will be #1
    entry = openTenant(orgId);
    cache.set(orgId, entry);
    // A failed open must not poison the cache forever — let the next
    // call retry (only evict if our promise is still the cached one).
    entry.catch(() => {
      if (cache.get(orgId) === entry) cache.delete(orgId);
    });
    // Bound the cache so total connections can't exhaust Postgres.
    enforceTenantPoolCap();
  }
  handouts.set(orgId, (handouts.get(orgId) ?? 0) + 1);
  return (await entry).db;
}

/** Pool accessor for callers that need raw pg (e.g. migration runner).
 *  Lazily opens the pool by going through getTenantDb. */
export async function getTenantPool(orgId: string): Promise<Pool> {
  rawAt.set(orgId, Date.now());
  await getTenantDb(orgId);
  return (await cache.get(orgId)!).pool;
}

/** Runtime-safe pool release for background cross-tenant sweeps. Closes and
 *  uncaches this tenant's pool ONLY if it has no checked-out clients (every
 *  connection idle, none waiting) — so a job that ticks across every tenant
 *  doesn't accumulate one live pool per org, while a pool a real request is
 *  mid-flight on is left untouched. The pool reopens lazily on the next
 *  `getTenantDb`. No-op if not cached or if the open failed.
 *
 *  Unlike `evictTenantPool` (used pre-`listen` and on org-delete, where an
 *  unconditional `pool.end()` is fine), this one is callable while the API
 *  is serving traffic — hence the idle guard. The guard and the cache delete
 *  run with no `await` between them, so no checkout can sneak in for the
 *  pool we're about to end. */
export async function releaseIdleTenantPool(orgId: string, ifSeqIs?: number): Promise<void> {
  const entry = cache.get(orgId);
  if (!entry) return;
  let pool: Pool;
  try {
    ({ pool } = await entry);
  } catch {
    return; // open failed — nothing to release (getTenantDb self-evicts)
  }
  // Snapshot + delete with no await gap: in-use → leave it for live traffic.
  if (cache.get(orgId) !== entry) return; // someone else churned it
  if (!poolIsIdle(pool)) return;
  // Recently handed out? A request may hold the Kysely ref but not have checked
  // out a connection yet (so the counts above look idle). The one caller who
  // may skip this wait is the access's OWN owner: when `ifSeqIs` matches the
  // current access seq, nobody else has been handed the pool since that access,
  // and the owner calling release means it is done — safe to close now. That is
  // what lets a cross-tenant sweep run at ~one open pool instead of one per org.
  const untouchedByOthers = mayFastClose({
    handoutsSinceOpen: handouts.get(orgId) ?? 0,
    currentSeq: accessSeq.get(orgId),
    mySeq: ifSeqIs,
  });
  if (!untouchedByOthers && Date.now() - (lastAccess.get(orgId) ?? 0) < RELEASE_GRACE_MS) {
    // In the window → NOT a no-op (that silent no-op is how sweeps exhausted
    // Postgres): retry once the window has passed. Quiet pools then close;
    // a pool real traffic keeps touching re-defers, which is correct.
    if (!pendingRelease.has(orgId)) {
      const t = setTimeout(() => {
        pendingRelease.delete(orgId);
        void releaseIdleTenantPool(orgId);
      }, RELEASE_GRACE_MS + 250);
      t.unref?.();
      pendingRelease.set(orgId, t);
    }
    return;
  }
  cache.delete(orgId);
  livePools.delete(orgId);
  lastAccess.delete(orgId);
  accessSeq.delete(orgId);
  handouts.delete(orgId);
  rawAt.delete(orgId);
  personAt.delete(orgId);
  const pending = pendingRelease.get(orgId);
  if (pending) {
    clearTimeout(pending);
    pendingRelease.delete(orgId);
  }
  try {
    await pool.end();
  } catch {
    // Already ending, or a client raced the end — harmless; the cache entry
    // is gone, so the next access opens a fresh pool.
  }
}

/** Scoped tenant-DB access for cross-tenant background sweeps: hands `fn` the
 *  db, then releases the pool — immediately when nothing else touched it since
 *  this access (the common sweep case), otherwise via the grace-deferred path.
 *  This is what keeps a sweep across N tenants at ~one open pool. */
export async function withTenantDbForSweep<T>(
  orgId: string,
  fn: (db: Kysely<TenantDB>) => Promise<T>,
): Promise<T> {
  // Every sweep passes through here, so this is where the process-wide cap
  // on sweep-held pools lives (see sweep-gate.ts). The pool is opened INSIDE
  // the slot, so waiting sweeps hold nothing.
  return sweepGate.run(async () => {
    const db = await getTenantDb(orgId);
    const mySeq = accessSeq.get(orgId);
    try {
      return await fn(db);
    } finally {
      if (!personServedRecently(personAt.get(orgId))) await releaseIdleTenantPool(orgId, mySeq);
    }
  });
}

/** The tenant sweeps' release, at the end of a visit: the pool is closed
 *  when nothing is borrowed and nobody waits, whoever touched it during the
 *  visit (a pass calling withDb inside its own visit bumps the access seq,
 *  which would make the idle-guarded release above defer for the grace
 *  window and leave one pool lingering per workspace walked). A request
 *  that was handed this workspace's Kysely during the visit and queries
 *  after the close goes through the shim, which re-acquires the live pool.
 *  A pool with a borrowed client is left to the grace-deferred path. */
export async function releaseSweepPool(orgId: string): Promise<void> {
  const entry = cache.get(orgId);
  if (!entry) return;
  let pool: Pool;
  try {
    ({ pool } = await entry);
  } catch {
    return;
  }
  if (cache.get(orgId) !== entry) return;
  if (personServedRecently(personAt.get(orgId))) return;
  if (!poolIsIdle(pool)) {
    await releaseIdleTenantPool(orgId);
    return;
  }
  await evictTenantPool(orgId);
}

/** For tenant deletion — also useful in tests to reset the pool when
 *  the underlying DB has been dropped/recreated.
 *
 *  `pool.end()` resolves only once every borrowed client is released, and it
 *  waits for that without bound; a request holding a client through a long
 *  query holds the deletion with it. `drainMs` caps the wait: past it the
 *  caller proceeds (org-delete terminates the backends next, which errors
 *  the held query through its own path and releases the client), and
 *  `drained:false` says so. Without `drainMs` the wait is the old unbounded
 *  one, which the boot-time sweeps want. */
export async function evictTenantPool(
  orgId: string,
  opts: { drainMs?: number } = {},
): Promise<{ drained: boolean; borrowed: number }> {
  const entry = cache.get(orgId);
  if (!entry) return { drained: true, borrowed: 0 };
  cache.delete(orgId);
  livePools.delete(orgId);
  lastAccess.delete(orgId);
  accessSeq.delete(orgId);
  handouts.delete(orgId);
  rawAt.delete(orgId);
  personAt.delete(orgId);
  const pending = pendingRelease.get(orgId);
  if (pending) {
    clearTimeout(pending);
    pendingRelease.delete(orgId);
  }
  let pool: Pool;
  try {
    ({ pool } = await entry);
  } catch {
    return { drained: true, borrowed: 0 }; // open() failed — nothing to close.
  }
  const ended = pool.end().then(
    () => true,
    () => true, // already ending, or a client raced the end — nothing left to wait for
  );
  if (opts.drainMs === undefined) {
    await ended;
    return { drained: true, borrowed: 0 };
  }
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), opts.drainMs);
  });
  const drained = await Promise.race([ended, bound]);
  clearTimeout(timer);
  // After end() the idle clients are gone; what is left is borrowed.
  return { drained, borrowed: drained ? 0 : pool.totalCount };
}
