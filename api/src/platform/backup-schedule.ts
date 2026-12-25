// Pure backup-schedule helpers — no DB / env imports, so they're unit-testable
// without a database.

const HOUR = 3_600_000;

/** How often a schedule asks for a backup, in ms (0 for "off"). */
export function intervalMs(schedule: string): number {
  return schedule === "daily" ? 24 * HOUR : schedule === "weekly" ? 7 * 24 * HOUR : 0;
}

/** True when a scheduled tick should be SKIPPED because a backup already ran
 *  within most of this schedule's interval. A legitimate on-cadence run (a full
 *  interval later) is never skipped. */
export function isRedundantScheduledRun(schedule: string, lastRunAt: Date | null, now: Date): boolean {
  const minGapMs = schedule === "daily" ? 20 * HOUR : schedule === "weekly" ? 6 * 24 * HOUR : 0;
  if (!lastRunAt || minGapMs === 0) return false;
  return now.getTime() - lastRunAt.getTime() < minGapMs;
}

/** When to try again after `failures` failures in a row: 15 minutes, then 1
 *  hour, then 4, never later than the schedule's own interval. */
export function retryDelayMs(failures: number, schedule: string): number {
  const steps = [15 * 60_000, HOUR, 4 * HOUR];
  const wait = steps[Math.min(Math.max(failures, 1), steps.length) - 1]!;
  const every = intervalMs(schedule);
  return every > 0 ? Math.min(wait, every) : wait;
}

/** A scheduled destination is late when nothing has succeeded for two of its
 *  intervals. Before its first success the clock starts when it was made. */
export function isLate(
  d: { schedule: string; enabled: boolean; last_success_at: Date | null; created_at: Date },
  now: Date,
): boolean {
  const every = intervalMs(d.schedule);
  if (!d.enabled || every === 0) return false;
  const since = d.last_success_at ?? d.created_at;
  return now.getTime() - since.getTime() > 2 * every;
}
