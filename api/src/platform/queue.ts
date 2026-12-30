// core-queue v0.1 — persistent background work.
//
// Public API:
//   enqueue({ orgId, queue, payload, runAt?, maxAttempts? }) → job id
//   registerWorker(queueName, handler)         — once per process
//   tick()                                       — one polling pass
//   startWorker()                                — kicks the 5s loop
//
// Pattern:
//   1. Modules call enqueue() to defer work.
//   2. Modules call registerWorker(name, fn) at boot to declare the
//      handler for jobs on that named queue.
//   3. A single setInterval-driven tick() in the api process pulls
//      ready jobs via SELECT FOR UPDATE SKIP LOCKED, locks each one,
//      runs the handler, then marks done OR schedules a retry with
//      exponential backoff.
//
// Locking is per-row via SKIP LOCKED so multiple api instances can
// race without colliding. The attempt is counted in the claim itself, so a job
// that kills the process runs out of attempts instead of returning for ever.
// A running job refreshes its lock every minute; a lock nobody has refreshed
// for 15 minutes is a crashed worker, and its job is reclaimed (or failed, if
// it has used every attempt) by the next sweep. A job finishes only where the
// lock is still this worker's.
//
// What this is NOT (yet):
//   - distributed coordination beyond SKIP LOCKED
//   - priority queues (FIFO within a named queue, run_at-ordered)
//   - dead-letter inspection UI (jobs stuck in 'failed' just sit)
//   - cron-style recurring jobs (core-recurrence is the right place
//     for that; a future iteration could wire scheduler → queue)

import { currentBecause, runBecause, runChain } from "../lib/request-context.js";
import { queuedPayload, readQueuedPayload } from "./queued-chain.js";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { meta } from "../db/meta.js";

const WORKER_ID = `${process.pid}-${randomUUID().slice(0, 8)}`;

// Max time we'll let a job hold its lock before we treat the worker
// as crashed and reclaim. 15min is generous for any reasonable
// handler; cron-style "every N minutes" jobs should be much shorter.
const STALE_LOCK_MS = 15 * 60 * 1000;
// A running job says it is alive this often, so a backup or an import that runs
// longer than STALE_LOCK_MS is never mistaken for a crashed worker's.
const HEARTBEAT_MS = 60 * 1000;
// The sweep reads the whole table's running rows; once in a while is enough.
const SWEEP_EVERY_MS = 30 * 1000;

// Worker poll cadence. Tight enough that a just-enqueued job runs
// within a few seconds; loose enough that an idle queue doesn't burn
// CPU. Per-tick scan is two indexed queries + one UPDATE so this is
// fine.
//
// Overridable via COBBLR_QUEUE_POLL_MS so the CI test suite can run it
// fast. Every queue-driven integration test hops the same runAt-delayed
// chain (assign -> poll -> poll -> complete); at the 5s prod cadence
// those hops stretch under the 8-fork runner's starved event loop until
// a CORRECT test overruns its budget — the whole class the digifab-pools
// bed-clear flake belonged to. A fast cadence in test drains the chain in
// ~1 tick and removes the class; prod keeps 5s. `|| 5_000` (not ??) so the
// compose empty-string case still falls back; Math.max floors it so a
// misconfig can't spin a busy loop.
const POLL_INTERVAL_MS = Math.max(50, Number(process.env.COBBLR_QUEUE_POLL_MS) || 5_000);

// Per-handler concurrency: how many jobs from one queue we'll claim
// in a single tick. Keep low so a slow handler can't starve other
// queues; multiple ticks give plenty of throughput.
const JOBS_PER_TICK = 5;

export type QueueHandler = (job: {
  id: string;
  orgId: string;
  payload: Record<string, unknown>;
  attempts: number;
}) => Promise<void> | void;

const handlers = new Map<string, QueueHandler>();

export class QueueRetryAfter extends Error {
  constructor(readonly seconds: number) { super("The remote service asked to retry later."); }
}

export interface EnqueueParams {
  orgId: string;
  queue: string;
  payload?: Record<string, unknown>;
  /** When to FIRST run the job. Default now (immediate). */
  runAt?: Date;
  /** Retry budget. Default 3. */
  maxAttempts?: number;
  /** What this job is. While a job with the same key on the same queue is
   *  still queued or running, enqueueing again returns that job instead of
   *  adding a second. */
  idempotencyKey?: string;
}

export async function enqueue(p: EnqueueParams): Promise<string> {
  const values = {
    org_id: p.orgId,
    queue: p.queue,
    payload: queuedPayload(p.payload ?? {}),
    run_at: (p.runAt ?? new Date()) as never,
    max_attempts: p.maxAttempts ?? 3,
    ...(p.idempotencyKey ? { idempotency_key: p.idempotencyKey } : {}),
  };
  if (!p.idempotencyKey) {
    // check-then-insert: no idempotency key, so nothing for two jobs to collide on
    const row = await meta.insertInto("core_queue_jobs").values(values as never).returning("id").executeTakeFirstOrThrow();
    return row.id;
  }
  const row = await meta
    .insertInto("core_queue_jobs")
    .values(values as never)
    .onConflict((oc) =>
      oc
        .columns(["org_id", "queue", "idempotency_key"])
        .where(sql<boolean>`idempotency_key is not null and status in ('queued', 'running')`)
        .doNothing(),
    )
    .returning("id")
    .executeTakeFirst();
  if (row) return row.id;
  const existing = await meta
    .selectFrom("core_queue_jobs")
    .select("id")
    .where("org_id", "=", p.orgId)
    .where("queue", "=", p.queue)
    .where("idempotency_key", "=", p.idempotencyKey)
    .where("status", "in", ["queued", "running"])
    .executeTakeFirst();
  // The one it collided with finished between the two statements: enqueue anew.
  return existing?.id ?? enqueue(p);
}

export function registerWorker(queue: string, handler: QueueHandler): void {
  if (handlers.has(queue)) {
    console.warn(`[queue] replacing handler for ${queue}`);
  }
  handlers.set(queue, handler);
}

/** "Which of these orgs already have a non-finished job on `queue`?"
 *  Caller passes the candidate org set + the queue name + which
 *  statuses count as "pending" (default queued+running). Returns the
 *  subset that do. Used by recurring-job seeders that want to avoid
 *  double-queuing on boot. */
export async function hasPendingJob(args: {
  orgIds: string[];
  queue: string;
  statuses?: Array<"queued" | "running" | "done" | "failed">;
}): Promise<Set<string>> {
  if (args.orgIds.length === 0) return new Set();
  const statuses = args.statuses ?? ["queued", "running"];
  const rows = await meta
    .selectFrom("core_queue_jobs")
    .select("org_id")
    .where("queue", "=", args.queue)
    .where("org_id", "in", args.orgIds)
    .where("status", "in", statuses)
    .execute();
  return new Set(rows.map((r) => r.org_id));
}

/** Reclaim stale locks (worker crashed mid-execution) so the next tick's claim
 *  can pick them up, or fail the job when the crash used its last attempt (the
 *  claim already counted it). Idempotent. */
async function sweepStaleLocks(): Promise<number> {
  const cutoff = new Date(Date.now() - STALE_LOCK_MS);
  const { rows } = await sql<{ id: string }>`
    update core_queue_jobs
       set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
           failed_at = case when attempts >= max_attempts then now() else failed_at end,
           error = case when attempts >= max_attempts then 'The worker stopped while running this job, every time it was tried.' else error end,
           locked_at = null, locked_by = null
     where status = 'running' and locked_at < ${cutoff}
    returning id`.execute(meta);
  return rows.length;
}

/** Jobs a queue has running here right now, across overlapping ticks. */
const inFlight = new Map<string, number>();
let lastSweepAt = 0;

type ClaimedJob = { id: string; org_id: string; queue: string; payload: Record<string, unknown>; attempts: number; max_attempts: number };

/** Pop up to `limit` ready jobs from EACH of `queues`, in ONE statement: a LATERAL per queue, each row locked via
 *  SKIP LOCKED and flipped to 'running', so the caller holds no meta connection while the handlers run.
 *
 *  ONE STATEMENT, NOT ONE PER QUEUE (#7719, 2026-10-22): the tick claimed each registered queue in parallel, one meta
 *  checkout each, so a tick held as many meta clients as there are queues. Main's test run 56224 on the CI box named
 *  it: 14 meta clients held by `no request: claim (queue.js)` at once, and the same burst had starved the suite's own
 *  API on run 55631 (33 held by timers, 80 of 80 in use). A claim now costs one client whatever the queue count.
 *  max_attempts comes back with the claim, which also drops the second SELECT each job made.
 *  `attempts` comes back counting THIS attempt: it is incremented here, before the handler runs, so a handler that
 *  takes the process down is still counted. Each queue has its own limit (what it has room for). */
async function claimAll(queues: string[], limits: number[]): Promise<ClaimedJob[]> {
  if (queues.length === 0) return [];
  const now = new Date();
  const { rows } = await sql<ClaimedJob>`
    update core_queue_jobs as j
       set status = 'running', locked_at = ${now}, locked_by = ${WORKER_ID}, attempts = j.attempts + 1
     where j.id in (
       select picked.id
         from unnest(${queues}::text[], ${limits}::int[]) as q(name, lim)
         cross join lateral (
           select id from core_queue_jobs
            where status = 'queued' and run_at <= ${now} and queue = q.name
            order by run_at asc
            limit q.lim
            for update skip locked
         ) as picked
     )
    returning j.id, j.org_id, j.queue, j.payload, j.attempts, j.max_attempts`.execute(meta);
  return rows.map((r) => ({ ...r, payload: (r.payload as Record<string, unknown>) ?? {} }));
}

/** Only the worker that holds a job's lock may finish it: one that was reclaimed
 *  while it ran (its lock went stale) must not overwrite the second run's state:
 *  each finishing update below says `locked_by = this worker and still running`. */
function lostLock(id: string, result: unknown): void {
  const n = (result as Array<{ numUpdatedRows?: bigint }> | undefined)?.[0]?.numUpdatedRows;
  if (n !== undefined && Number(n) === 0) console.warn(`[queue] job ${id} finished after its lock was taken over; its result was not recorded`);
}

async function markDone(id: string): Promise<void> {
  lostLock(id, await meta
    .updateTable("core_queue_jobs")
    .set({
      status: "done",
      locked_at: null,
      locked_by: null,
      completed_at: new Date(),
    } as never)
    .where("id", "=", id)
    .where("locked_by", "=", WORKER_ID)
    .where("status", "=", "running")
    .execute());
}

/** Keep a running job's lock fresh while its handler runs. */
async function heartbeat(id: string): Promise<void> {
  await meta
    .updateTable("core_queue_jobs")
    .set({ locked_at: new Date() } as never)
    .where("id", "=", id)
    .where("locked_by", "=", WORKER_ID)
    .where("status", "=", "running")
    .execute()
    .catch((err) => console.error(`[queue] heartbeat for job ${id} failed:`, (err as Error).message));
}

/** `attempts` counts the attempt that just failed: the claim already added it. */
async function markFailedOrRetry(
  id: string,
  attempts: number,
  maxAttempts: number,
  err: Error,
): Promise<"retried" | "failed"> {
  if (attempts >= maxAttempts) {
    lostLock(id, await meta
      .updateTable("core_queue_jobs")
      .set({
        status: "failed",
        locked_at: null,
        locked_by: null,
        failed_at: new Date(),
        error: err.message.slice(0, 2000),
      } as never)
      .where("id", "=", id)
      .where("locked_by", "=", WORKER_ID)
      .where("status", "=", "running")
      .execute());
    return "failed";
  }
  // Exponential backoff: 5s, 30s, 3m, 18m, ... bounded at 1h.
  const delaySec = Math.max(Math.min(5 * 6 ** (attempts - 1), 3600), err instanceof QueueRetryAfter ? err.seconds : 0);
  const nextRun = new Date(Date.now() + delaySec * 1000);
  lostLock(id, await meta
    .updateTable("core_queue_jobs")
    .set({
      status: "queued",
      locked_at: null,
      locked_by: null,
      run_at: nextRun as never,
      error: err.message.slice(0, 2000),
    } as never)
    .where("id", "=", id)
    .where("locked_by", "=", WORKER_ID)
    .where("status", "=", "running")
    .execute());
  return "retried";
}

export interface TickResult {
  ran: number;
  failed: number;
  retried: number;
  staleReclaimed: number;
}

/** One polling pass. Reclaims stale locks, then for each registered
 *  handler gets up to JOBS_PER_TICK ready jobs, all claimed in one
 *  statement, and invokes the handler. Errors per job are logged + retried; the loop never
 *  takes down the worker. */
export async function tick(): Promise<TickResult> {
  let staleReclaimed = 0;
  if (Date.now() - lastSweepAt >= SWEEP_EVERY_MS) {
    lastSweepAt = Date.now();
    staleReclaimed = await sweepStaleLocks();
  }
  let ran = 0;
  let failed = 0;
  let retried = 0;

  // One claim for every queue that has room (claimAll), then each queue's jobs in parallel: a slow handler on one
  // queue shouldn't block another queue's throughput. A queue whose handlers are still running from an earlier tick is
  // asked for only what it has room for, so one queue never runs more than JOBS_PER_TICK at once however slow it is.
  const open = Array.from(handlers.keys()).filter((q) => JOBS_PER_TICK - (inFlight.get(q) ?? 0) > 0);
  const claimed = await claimAll(open, open.map((q) => JOBS_PER_TICK - (inFlight.get(q) ?? 0)));
  const byQueue = new Map<string, ClaimedJob[]>();
  for (const job of claimed) {
    byQueue.set(job.queue, [...(byQueue.get(job.queue) ?? []), job]);
    inFlight.set(job.queue, (inFlight.get(job.queue) ?? 0) + 1);
  }
  await Promise.all(
    Array.from(byQueue.entries()).map(async ([queue, jobs]) => {
      const handler = handlers.get(queue);
      for (const job of jobs) {
        const beat = setInterval(() => void heartbeat(job.id), HEARTBEAT_MS);
        try {
          if (!handler) throw new Error(`no worker is registered for ${queue}`);
          const saved = readQueuedPayload(job.payload);
          await runChain(() => runBecause({ rule: saved.rule ?? currentBecause()?.rule ?? `The queued ${queue.replace(/[._-]/g, " ")} work is due or being retried.` }, () => handler({
            id: job.id,
            orgId: job.org_id,
            payload: saved.payload,
            // Attempts made BEFORE this one, as handlers have always read it.
            attempts: job.attempts - 1,
          }), job.org_id), saved.chain);
          await markDone(job.id);
          ran++;
        } catch (err) {
          const outcome = await markFailedOrRetry(job.id, job.attempts, job.max_attempts, err as Error);
          if (outcome === "failed") failed++;
          else retried++;
          console.error(
            `[queue:${queue}] job ${job.id} ${outcome}:`,
            (err as Error).message,
          );
        } finally {
          clearInterval(beat);
          inFlight.set(queue, Math.max(0, (inFlight.get(queue) ?? 1) - 1));
        }
      }
    }),
  );

  return { ran, failed, retried, staleReclaimed };
}

let timer: ReturnType<typeof setInterval> | null = null;
let stopping = false;

export function startWorker(): void {
  if (timer) return;
  stopping = false;
  async function loop() {
    if (stopping) return;
    try {
      await tick();
    } catch (err) {
      console.error("[queue] tick failed:", (err as Error).message);
    }
  }
  // Run an immediate first tick so freshly-enqueued jobs don't wait
  // POLL_INTERVAL_MS just because they happen to land between ticks.
  void loop();
  timer = setInterval(() => void loop(), POLL_INTERVAL_MS);
  console.log(
    `[queue] worker ${WORKER_ID} started — ticking every ${POLL_INTERVAL_MS / 1000}s`,
  );
}

export function stopWorker(): void {
  stopping = true;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
