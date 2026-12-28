// How pieces move through a job: pure rules over the counts, no database.
//
// A job starts with its quantity in front of the first operation. What an
// operation reports good is what the next one has to work on, so three
// operations can run at once on three parts of one job. Scrap leaves the job
// where it happened; a split takes pieces out in front of an operation and
// carries them on in a job of their own; rework is counted, and the pieces
// stay in front of the operation until they come out good or scrap.

export type JobOpStatus = "waiting" | "ready" | "doing" | "paused" | "blocked" | "done" | "skipped";

export interface FlowOp {
  id: string;
  status: JobOpStatus;
  good: number;
  scrap: number;
  /** Pieces that left in front of this operation, into jobs split off here. */
  split: number;
}

export interface FloorPolicy {
  allow_out_of_sequence: boolean;
  over_report_pct: number;
  scrap_limit_pct: number | null;
}

export const DEFAULT_POLICY: FloorPolicy = { allow_out_of_sequence: false, over_report_pct: 0, scrap_limit_pct: null };

export interface OpFlow {
  id: string;
  /** Everything that has reached this operation so far. */
  arrived: number;
  /** In front of it now: the operation's work in progress. */
  available: number;
  /** The most it can still report, good and scrap together. */
  reportable: number;
  /** Still to do here before the job is through: what is available and what is still upstream. */
  remaining: number;
  /** Nothing more will arrive. */
  settled: boolean;
  /** What has gone on to the next operation, or out of the job after the last. */
  passed: number;
}

/** Counts are kept to a thousandth, so 0.1 + 0.2 is 0.3 and never leaves a sliver to do. */
export const round3 = (n: number): number => Math.round((n + Number.EPSILON) * 1000) / 1000;

export function flowOf(jobQty: number, ops: readonly FlowOp[], policy: FloorPolicy): OpFlow[] {
  const out: OpFlow[] = [];
  let arrived = round3(jobQty);
  // The most that could ever reach this operation, whatever is upstream now.
  let expected = round3(jobQty);
  let settled = true;
  for (const op of ops) {
    const skipped = op.status === "skipped";
    expected = round3(expected - op.split);
    const waiting = round3(arrived - op.split - op.scrap - (skipped ? 0 : op.good));
    const available = skipped ? 0 : Math.max(0, waiting);
    const done = round3(op.good + op.scrap);
    const base = policy.allow_out_of_sequence ? Math.max(expected, round3(arrived - op.split)) : round3(arrived - op.split);
    const limit = round3(base * (1 + policy.over_report_pct / 100));
    out.push({
      id: op.id,
      arrived,
      available,
      reportable: skipped ? 0 : Math.max(0, round3(limit - done)),
      remaining: skipped ? 0 : Math.max(0, round3(expected - done)),
      settled,
      passed: skipped ? Math.max(0, waiting) : op.good,
    });
    // More may still come out of here while pieces wait or are still upstream.
    settled = settled && (skipped || available <= 0);
    arrived = skipped ? Math.max(0, waiting) : op.good;
    // Reported past what arrived, or everything here is done: the next one expects what really came out.
    expected = settled ? arrived : Math.max(arrived, round3(expected - op.scrap));
  }
  return out;
}

/** Good pieces out of the last operation: what the job itself has made. */
export function madeBy(flow: readonly OpFlow[], jobQty: number): number {
  return flow.length ? flow[flow.length - 1]!.passed : round3(jobQty);
}

/** The state each operation should be in now that the counts are what they are.
 *  A person's own word (paused, blocked, skipped) stands until the work is through. */
export function settleStatus(op: FlowOp, f: OpFlow, policy: FloorPolicy): JobOpStatus {
  if (op.status === "skipped" || op.status === "blocked") return op.status;
  const through = f.settled && f.available <= 0;
  if (through) return "done";
  const canWork = f.available > 0 || (policy.allow_out_of_sequence && f.remaining > 0);
  if (op.status === "doing" || op.status === "paused") return op.status;
  return canWork ? "ready" : "waiting";
}

/** Whether this operation's scrap is past the workspace's limit. */
export function pastScrapLimit(op: Pick<FlowOp, "good" | "scrap">, policy: FloorPolicy, arrived: number): boolean {
  if (policy.scrap_limit_pct === null || op.scrap <= 0 || arrived <= 0) return false;
  return (op.scrap / arrived) * 100 > policy.scrap_limit_pct;
}

/** Minutes still to work here: the setup while nothing has been reported, then so much a piece. */
export function minutesLeft(op: { setup_minutes: number; est_minutes: number; started: boolean }, remaining: number): number {
  if (remaining <= 0) return 0;
  return round3((op.started ? 0 : op.setup_minutes) + op.est_minutes * remaining);
}
