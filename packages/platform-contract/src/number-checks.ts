import { sql, type Kysely, type RawBuilder } from "kysely";
import { countOf } from "@cobblr/platform-contract/plural";

export interface NumberDifference { id: string; label: string; href: string }
/** Records with nothing to compare against. Normal, never a failure: `count`
 *  is null where they cannot be counted, and `reason` is a whole sentence. */
export interface NotCompared { count: number | null; reason: string }
export interface NumberCheckContext { db: Kysely<unknown>; orgId: string; signal: AbortSignal; progress?: (note: string, count: number, examples: NumberDifference[]) => void }
export interface NumberCheck {
  id: string;
  module?: string;
  timeoutMs?: number;
  runLast?: boolean;
  requires?: readonly string[];
  dependencyNote?: string;
  database?: "platform";
  name: string;
  compares: string;
  limits: string;
  run(context: NumberCheckContext): Promise<{ count: number; examples: NumberDifference[]; notCompared?: NotCompared }>;
}
export interface NumberCheckResult {
  id: string; name: string; compares: string; limits: string;
  /** `unfinished` is only an error, a timeout or a stopped run; `not_compared`
   *  is an area that could not be compared at all, such as with stock off. */
  status: "agrees" | "differs" | "not_compared" | "unfinished";
  count: number | null; examples: NumberDifference[]; notCompared?: NotCompared;
  /** Why it could not finish. */
  note?: string;
}
export interface NumberReport {
  at: string; status: "all_agree" | "some_differ" | "unfinished";
  /** The result in one or two sentences, the same for the page and the assistant. */
  answer: string;
  /** How much was not compared yet, when anything was not. */
  notCompared?: string;
  checks: NumberCheckResult[];
}

export function numberReport(checks: NumberCheckResult[], at = new Date().toISOString()): NumberReport {
  const differences = checks.reduce((total, check) => total + (check.count ?? 0), 0);
  const stopped = checks.filter(check => check.status === "unfinished");
  const said: string[] = [];
  if (differences) said.push(`${countOf(differences, "record")} ${differences === 1 ? "does" : "do"} not match.`);
  if (stopped.length) said.push(`Stopped before the end: ${stopped.length === 1 ? stopped[0]!.name : countOf(stopped.length, "area")} could not finish.`);
  const apart = checks.flatMap(check => check.notCompared ? [check.notCompared] : []);
  const counted = apart.reduce((total, one) => total + (one.count ?? 0), 0);
  return {
    at, checks,
    status: stopped.length ? "unfinished" : differences ? "some_differ" : "all_agree",
    answer: said.join(" ") || "Everything compared agrees.",
    ...(apart.length ? { notCompared: counted ? `${countOf(counted, "record")} not compared yet` : "Some records not compared yet" } : {}),
  };
}

/** A check's `notCompared` for a count, or nothing when every record had
 *  something to compare against. */
export function notCompared(count: number, reason: (one: boolean) => string): { notCompared?: NotCompared } {
  return { notCompared: count ? { count, reason: reason(count === 1) } : undefined };
}
const checks = new Map<string, NumberCheck>();
/** platform().numberChecks: what each module compares when an owner asks whether the numbers agree. */
export interface PlatformNumberChecks {
  register(check: NumberCheck): void;
  list(): NumberCheck[];
}

export function registerNumberCheck(check: NumberCheck): void { checks.set(check.id, check); }
export function registeredNumberChecks(): NumberCheck[] { return [...checks.values()]; }

export async function readNumberPages(context: NumberCheckContext, rows: RawBuilder<NumberDifference>) {
  let after = "";
  let count = 0;
  const examples: NumberDifference[] = [];
  for (;;) {
    context.signal.throwIfAborted();
    const page = await sql<NumberDifference>`select * from (${rows}) differences
      where id > ${after} order by id limit 100`.execute(context.db);
    for (const row of page.rows) {
      count++;
      if (examples.length < 5) examples.push(row);
    }
    if (page.rows.length < 100) break;
    after = page.rows[page.rows.length - 1]!.id;
  }
  return { count, examples };
}

export async function* numberRecordPages<T extends { id: string }>(context: NumberCheckContext, rows: RawBuilder<T>) {
  let after = "";
  for (;;) {
    context.signal.throwIfAborted();
    const page = await sql<T>`select * from (${rows}) records where id > ${after} order by id limit 500`.execute(context.db);
    if (!page.rows.length) return;
    yield page.rows;
    after = page.rows[page.rows.length - 1]!.id;
    if (page.rows.length < 500) return;
  }
}

export function numberDifferences() {
  const result = { count: 0, examples: [] as NumberDifference[] };
  return { result, add(row: NumberDifference) {
    result.count++;
    result.examples.push(row);
    result.examples.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    result.examples.length = Math.min(result.examples.length, 5);
  } };
}

/** Two saved amounts of the same thing. Counts are rounded where they are
 *  stored (a tracker keeps three decimals), so a thousandth is not a fault. */
export function amountsAgree(a: string | number, b: string | number): boolean {
  return Math.abs(Number(a) - Number(b)) <= 0.001 + 1e-9;
}

/** A request and its retry get this long to finish before unfinished work
 *  counts as a difference: a check run mid-request is not a fault. */
export const STILL_FINISHING = sql.raw("interval '10 minutes'");
