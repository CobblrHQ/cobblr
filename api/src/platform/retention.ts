// How long the shared database keeps what piles up in it, and the one sweep
// that removes what is past it.
//
// EVERY KIND SHIPS OFF. A kind is on only when its setting is a positive whole
// number of days; unset, empty, zero or anything unreadable is off, so a typo
// can never turn a delete on or make a window shorter than meant. Nothing here
// runs at boot: the first sweep is a day after the api starts.
//
// EVERY KIND HAS A DRY RUN. `retentionDryRun()` counts what the sweep would
// remove right now and removes nothing, whether the kind is on or not (the
// count is what an operator reads before turning it on). It is on the
// operator console (GET /super-admin/retention) and in the api's log at start.
//
// What a sweep removes is in batches of BATCH rows, at most MAX_BATCHES a
// sweep, so one sweep never holds the table: a large backlog is worked off
// over several days. One api process at a time (runExclusive).
//
// Kinds:
//   inbound_email_bodies  the text, HTML and attachments of a forwarded email,
//                         N days after it was handled (the row stays: it is
//                         the record of what was done with it)
//   inbound_email_rows    the whole row, N days after it arrived
//   activity_log          History lines, N days after they happened
//   queue_done            finished background jobs, N days after they finished
//   queue_failed          failed background jobs, N days after they failed
//
// Keep the pure parts free of imports of ../db/meta.js: it checks the
// environment and exits without it.

import { sql, type RawBuilder } from "kysely";
import { runExclusive } from "./exclusive.js";

export const RETENTION_KINDS = ["inbound_email_bodies", "inbound_email_rows", "activity_log", "queue_done", "queue_failed"] as const;
export type RetentionKind = (typeof RETENTION_KINDS)[number];

export interface RetentionSpec {
  setting: string;
  /** What goes, for the console. */
  removes: string;
}

export const RETENTION: Record<RetentionKind, RetentionSpec> = {
  inbound_email_bodies: { setting: "INBOUND_EMAIL_BODY_RETENTION_DAYS", removes: "the text, HTML and attachments of a forwarded email, N days after it was handled" },
  inbound_email_rows: { setting: "INBOUND_EMAIL_RETENTION_DAYS", removes: "a forwarded email entirely, N days after it arrived" },
  activity_log: { setting: "ACTIVITY_LOG_RETENTION_DAYS", removes: "History lines, N days after they were written" },
  queue_done: { setting: "QUEUE_DONE_RETENTION_DAYS", removes: "finished background jobs, N days after they finished" },
  queue_failed: { setting: "QUEUE_FAILED_RETENTION_DAYS", removes: "failed background jobs, N days after they failed" },
};

export const BATCH = 5_000;
export const MAX_BATCHES = 40;
/** Rest between batches, so the writes the api is serving are never queued behind a run of deletes. */
export const BATCH_PAUSE_MS = 250;

/** A kind's window in days, or null when it is off. Pure. */
export function retentionDays(kind: RetentionKind, env: NodeJS.ProcessEnv = process.env): number | null {
  return configuredRetentionDays(RETENTION[kind].setting, env);
}

export function configuredRetentionDays(setting: string, env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = String(env[setting] ?? "").trim();
  if (!/^[0-9]+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function cutoffOf(days: number, now: Date): Date {
  return new Date(now.getTime() - days * 86_400_000);
}

/** What a sweep needs from the database; the real one is below. */
export interface RetentionStore {
  /** How many rows of the kind are older than the cutoff. */
  count(kind: RetentionKind, cutoff: Date): Promise<number>;
  /** Removes up to `limit` such rows; returns how many. */
  remove(kind: RetentionKind, cutoff: Date, limit: number): Promise<number>;
}

export interface RetentionLine {
  kind: RetentionKind;
  setting: string;
  /** Null: off. */
  days: number | null;
  /** What a sweep would remove now (a count of what is past the window, or of
   *  what a window of the tested size would reach when the kind is off: null). */
  would_remove: number | null;
}

/** Counts, never removes. For a kind that is off the count is null: a window
 *  the operator has not chosen has no cutoff to count against. `trial` asks
 *  what a window of that many days would reach, for the same kind. */
export async function retentionDryRun(
  store: RetentionStore,
  opts: { env?: NodeJS.ProcessEnv; now?: Date; trial?: Partial<Record<RetentionKind, number>> } = {},
): Promise<RetentionLine[]> {
  const now = opts.now ?? new Date();
  const out: RetentionLine[] = [];
  for (const kind of RETENTION_KINDS) {
    const days = retentionDays(kind, opts.env);
    const tryDays = opts.trial?.[kind] ?? days;
    out.push({
      kind,
      setting: RETENTION[kind].setting,
      days,
      would_remove: tryDays ? await store.count(kind, cutoffOf(tryDays, now)) : null,
    });
  }
  return out;
}

export interface RetentionRun {
  kind: RetentionKind;
  removed: number;
  /** True when the sweep stopped at its batch limit with more to go. */
  more: boolean;
}

/** Removes what is past each ON kind's window, in batches. Off kinds are not touched. */
export async function runRetention(
  store: RetentionStore,
  opts: { env?: NodeJS.ProcessEnv; now?: Date; pauseMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<RetentionRun[]> {
  const pauseMs = opts.pauseMs ?? BATCH_PAUSE_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? new Date();
  const out: RetentionRun[] = [];
  for (const kind of RETENTION_KINDS) {
    const days = retentionDays(kind, opts.env);
    if (days === null) continue;
    const cutoff = cutoffOf(days, now);
    let removed = 0;
    let more = false;
    for (let i = 0; i < MAX_BATCHES; i++) {
      const n = await store.remove(kind, cutoff, BATCH);
      removed += n;
      if (n < BATCH) break;
      if (i === MAX_BATCHES - 1) more = true;
      else await sleep(pauseMs);
    }
    out.push({ kind, removed, more });
  }
  return out;
}

/** One definition of "past its window" per kind. The count the dry run shows
 *  and the rows a sweep removes are built from THIS, so the number an operator
 *  reads is the number removed. No ORDER BY: on a table with a BRIN index it
 *  made every batch sort the whole backlog, and oldest-first is not needed
 *  (every batch removes only rows already past the window). Pure. */
export function retentionTarget(kind: RetentionKind, cutoff: Date): { table: string; where: RawBuilder<unknown>; set?: RawBuilder<unknown> } {
  switch (kind) {
    case "inbound_email_bodies":
      return {
        table: "inbound_emails",
        where: sql`processed_at < ${cutoff} and (text_body is not null or html_body is not null or attachments <> '[]'::jsonb)`,
        set: sql`text_body = null, html_body = null, attachments = '[]'::jsonb`,
      };
    case "inbound_email_rows":
      return { table: "inbound_emails", where: sql`received_at < ${cutoff}` };
    case "activity_log":
      return { table: "activity_log", where: sql`occurred_at < ${cutoff}` };
    case "queue_done":
      return { table: "core_queue_jobs", where: sql`status = 'done' and completed_at < ${cutoff}` };
    case "queue_failed":
      return { table: "core_queue_jobs", where: sql`status = 'failed' and failed_at < ${cutoff}` };
  }
}

export function retentionQueries(kind: RetentionKind, cutoff: Date, limit: number): { count: RawBuilder<{ n: string | number }>; remove: RawBuilder<unknown> } {
  const t = retentionTarget(kind, cutoff);
  const table = sql.table(t.table);
  const inner = sql`select id from ${table} where ${t.where} limit ${limit}`;
  return {
    count: sql<{ n: string | number }>`select count(*) as n from ${table} where ${t.where}`,
    remove: t.set ? sql`update ${table} set ${t.set} where id in (${inner})` : sql`delete from ${table} where id in (${inner})`,
  };
}

/** A statement that is stopped, not left holding the table: a slow count or a
 *  lock another writer holds ends in an error the sweep logs and retries
 *  tomorrow. */
const STATEMENT_TIMEOUT_MS = 120_000;
const LOCK_TIMEOUT_MS = 5_000;

/** The real store, on the shared database. */
export async function metaRetentionStore(): Promise<RetentionStore> {
  const { meta } = await import("../db/meta.js");
  const timed = async <T>(q: RawBuilder<T>) =>
    meta.transaction().execute(async (trx) => {
      await sql`select set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true), set_config('lock_timeout', ${String(LOCK_TIMEOUT_MS)}, true)`.execute(trx);
      return q.execute(trx);
    });
  return {
    async count(kind, cutoff) {
      const r = await timed(retentionQueries(kind, cutoff, 0).count);
      return Number((r.rows[0] as { n: string | number }).n);
    },
    async remove(kind, cutoff, limit) {
      const r = await timed(retentionQueries(kind, cutoff, limit).remove);
      return Number(r.numAffectedRows ?? 0);
    },
  };
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Daily. The first sweep is a day after the api starts, never at boot. */
export function startRetentionSweep(): void {
  if (timer) return;
  const run = () =>
    // SKIP-IF-BUSY OK: a daily tick; the holder sweeps, and what's left is swept tomorrow
    runExclusive("platform.retention", async () => {
      const runs = await runRetention(await metaRetentionStore());
      for (const r of runs) {
        if (r.removed || r.more) console.log(`[retention] ${r.kind}: removed ${r.removed}${r.more ? ", more to go tomorrow" : ""}`);
      }
    }).catch((err) => console.error("[retention] sweep failed:", (err as Error).message));
  timer = setInterval(run, 24 * 60 * 60 * 1000);
  timer.unref?.();
}
