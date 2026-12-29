// The per-lint wall-clock budget: what "this lint got slow" means on a machine
// whose speed changes from run to run.
//
// TWO RULES FAILED BEFORE THIS ONE, both on the same day, both on contention:
//
//   1. A fixed 45s. Three agents pushing at once took a compiler-cost lint from
//      16s to 58s on a change that touched nothing; the fix was a 150s override
//      and a trap-list line telling builders to read "over the budget" as noise.
//   2. A ratio of the run's own median (#2924). The median does not move under
//      load: 200 of the 250 lints are process-startup-bound at ~0.5s and stay
//      there, so the median sat at 0.69s while the lints that do real work
//      scaled 2.2x and a stalled one scaled 59x. Red on main within the hour.
//
// WHAT THE DATA SAYS (CI runs 21205 quiet vs 21210 contended, 2026-09-13):
//   - quiet vs quiet, per lint: p50 0.94x, p95 1.32x, max 2.05x. A per-lint
//     baseline from a quiet run is TIGHT.
//   - contended vs quiet, the lints over 2s quiet (the ones that scale with
//     the machine): 0.5x to 2.2x, median 1.6x. That median is the run's
//     contention factor, and it is measurable from the run itself.
//   - contended vs quiet, everything: p95 3.9x, p99 6.2x, and two STALLS at
//     19x and 59x (changelog-names-ui 13s, fixtures-tracked 34s; both 0.5s
//     the next run). Under load a single lint can stall for half a minute on
//     scheduling or IO alone. No per-lint number, however scaled, separates
//     that stall from a regression in the same run.
//
// THE RULE:
//   - The baseline is PER LINT, from the recorded quiet run in
//     scripts/lint-durations.json (refreshed with `run-lints.mjs --record` on an
//     idle machine; refused when the run is contended).
//   - The run's contention FACTOR is the median of (now / quiet) over the lints
//     with a quiet time of at least SCALING_MS: those are the ones that follow
//     the machine. Never below 1 (a faster machine does not tighten budgets).
//   - A QUIET run (factor at or under CONTENDED_AT) judges every lint against
//     quiet_i * factor * MARGIN + FLOOR_MS. The floor is what absorbs a stall
//     the factor cannot see: the factor is a median over ~11 lints and reads
//     1.0 on runs where one 0.9s lint took 6s (feature-defaults, run 21246)
//     and the compiler lint took 13s longer. Swept over ten real runs with
//     MARGIN 3: a 2s floor fails five of them on noise, 5s fails four, 10s
//     fails none. So a 0.5s lint has to reach ~11s to be called a regression
//     on a quiet run; that is the sensitivity this runner's noise allows, and
//     a lint that adds ten seconds serial is what "became the CI job" starts
//     to look like. (fixtures-tracked, the lint behind four of those five,
//     was walking node_modules; that was a real cost bug and was fixed.)
//   - A run is CONTENDED when its factor is over CONTENDED_AT, or the box
//     itself reads starved whatever the factor says: PSI io full at or over
//     IO_CONTENDED_AT, or PSI cpu some at or over CPU_CONTENDED_AT (other jobs
//     on the machine, which this run's own factor cannot see).
//   - A CONTENDED run cannot judge a single lint (see the stalls), and the rule
//     says so rather than pretending: only the hard CEILING applies, the runner
//     prints the factor and that per-lint budgets are deferred, and the next
//     quiet run (most runs are quiet) judges them. A regression big enough to
//     BE the CI job is caught on any machine by the ceiling. A lint over the
//     ceiling whose QUIET time says it cannot be the job (quiet * MARGIN under
//     the ceiling) is re-measured alone once, on any run: run 22733 (2026-09-17)
//     reddened main with every lint passing when a 2.70x load carried the
//     16.6s compiler lint to 127s. A stall does not reproduce alone; a
//     regression does, and still fails.
//   - A lint the snapshot has never heard of is judged against the snapshot's
//     median as its quiet time: a new lint is cheap or it is recorded, and
//     recording it is the decision. Nothing is fail-open.
//   - A run of fewer than MIN_SAMPLE lints (--only) has no factor worth
//     trusting; only the ceiling applies.
//
// The absolute number survives only as the CEILING: a lint over it fails on any
// machine because at that length it IS the CI job whatever the factor says. The
// known regression (ci-sink at 151s) trips it; the worst stall measured under
// a 3-job load (34s) does not.

import { readFileSync } from "node:fs";

export const MARGIN = 3;
export const FLOOR_MS = 10_000;
export const SCALING_MS = 2_000;
export const CONTENDED_AT = 1.5;
/** The box's I/O pressure (PSI `io` full, avg60, percent) at or above which
 *  a run is contended whatever the CPU factor says. Run 23230 (2026-09-18)
 *  went red on lint:staged-docs-reachable, 500 small file reads, at 14.5s
 *  against a quiet 0.37s and 14.5s again re-measured alone, on a run whose
 *  CPU factor read 1.26x: the box was in a docker prune (26 GB reclaimed,
 *  `full avg300` at 10%), and a stall in the disk does not show in a factor
 *  taken over CPU-bound lints. PSI is the kernel's own reading of time every
 *  task spent waiting on I/O, so it is the same shape of evidence as the
 *  factor, from the other axis. */
export const IO_CONTENDED_AT = 10;

/** PSI io "full" avg60, in percent, from /proc/pressure/io; null where the
 *  kernel does not offer it (macOS, an old kernel, a container without it). */
export function ioPressure(text) {
  try {
    const src = text ?? readFileSync("/proc/pressure/io", "utf8");
    const m = /^full .*?avg60=([\d.]+)/m.exec(src);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}
/** The box's CPU pressure (PSI `cpu` some, avg60, percent) at or above which
 *  a run is contended whatever the factor says. The factor compares this
 *  run's lints with their own quiet times, so it cannot see a box that other
 *  jobs are starving: on 2026-09-28 the CI box sat at a load of 55 to 65 on
 *  12 cores, PSI cpu some avg60 76%, and two runs went red on a factor of
 *  1.00x, lint:scripts-typecheck at 104.8s re-measured alone (quiet 16.6s)
 *  and lint:surface-names at 21.0s alone (quiet 0.69s), neither touched by
 *  the change under test. The re-measure cannot help there: alone in this
 *  job is not alone on the box. */
export const CPU_CONTENDED_AT = 40;

/** PSI cpu "some" avg60, in percent, from /proc/pressure/cpu; null where the
 *  kernel does not offer it. */
export function cpuPressure(text) {
  try {
    const src = text ?? readFileSync("/proc/pressure/cpu", "utf8");
    const m = /^some .*?avg60=([\d.]+)/m.exec(src);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}
export const CEILING_MS = 120_000;
export const MIN_SAMPLE = 20;

export function median(values) {
  const s = values.slice().sort((a, b) => a - b);
  if (s.length === 0) return 0;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The run's contention factor: how much slower the lints that follow the
 *  machine ran than their quiet baseline. 1 when nothing can be compared. */
export function contentionFactor(results, quietMs, opts = {}) {
  const scalingMs = opts.scalingMs ?? SCALING_MS;
  const ratios = [];
  for (const r of results) {
    const q = quietMs[r.name];
    if (q && q >= scalingMs) ratios.push(r.ms / q);
  }
  if (ratios.length === 0) return 1;
  return Math.max(1, median(ratios));
}

/**
 * Judge one run. `results` is [{ name, ms }]; `quietMs` is the snapshot's
 * per-lint quiet time. Returns the factor, whether the run counted as
 * contended, every lint over its budget (slowest first, each with why), and
 * the lints the snapshot does not know.
 */
export function overBudget(results, quietMs = {}, opts = {}) {
  const margin = opts.margin ?? MARGIN;
  const floorMs = opts.floorMs ?? FLOOR_MS;
  const contendedAt = opts.contendedAt ?? CONTENDED_AT;
  const ceilingMs = opts.ceilingMs ?? CEILING_MS;
  const minSample = opts.minSample ?? MIN_SAMPLE;
  const known = Object.values(quietMs);
  const unknownQuiet = median(known);
  const factor = contentionFactor(results, quietMs, opts);
  const sampled = results.length >= minSample && known.length > 0;
  const io = opts.ioPressure ?? null;
  const ioContended = io !== null && io >= (opts.ioContendedAt ?? IO_CONTENDED_AT);
  const cpu = opts.cpuPressure ?? null;
  const cpuContended = cpu !== null && cpu >= (opts.cpuContendedAt ?? CPU_CONTENDED_AT);
  const contended = sampled && (factor > contendedAt || ioContended || cpuContended);
  const perLint = sampled && !contended;
  const over = [];
  const unknown = [];
  for (const r of results) {
    const q = quietMs[r.name];
    if (!q) unknown.push(r.name);
    const quiet = q || unknownQuiet;
    const budget = perLint ? quiet * factor * margin + floorMs : Infinity;
    if (r.ms > ceilingMs) {
      over.push({ name: r.name, ms: r.ms, budgetMs: ceilingMs, why: `over the ${ceilingMs / 1000}s hard ceiling` });
    } else if (r.ms > budget) {
      over.push({
        name: r.name,
        ms: r.ms,
        budgetMs: budget,
        why:
          `${(r.ms / quiet).toFixed(1)}x its quiet ${(quiet / 1000).toFixed(2)}s` +
          (q ? "" : " (not in the snapshot; the snapshot median stands in)") +
          ` on a run at ${factor.toFixed(2)}x (limit ${(budget / 1000).toFixed(1)}s)`,
      });
    }
  }
  over.sort((a, b) => b.ms - a.ms);
  return { factor, contended, perLint, over, unknown, ioPressure: io, ioContended, cpuPressure: cpu, cpuContended };
}

/**
 * Judge a run, re-measuring alone any lint over its per-lint budget.
 *
 * A stall does not reproduce: run 21374 read as quiet (factor 1.09) while two
 * 0.4s lints that started in the same wave as the compiler took 11-13s, and
 * no floor sized on the runs before it would have absorbed that (6s, then
 * 12.8s, then 33.6s: the tail grows every time it is measured). A regression
 * does reproduce. So a lint over its per-lint budget is run again, alone, once
 * the pool has drained, and judged on that time; both numbers are kept so the
 * log tells the story. The ceiling is never re-measured (a lint that IS the CI
 * job is not a stall) and a contended run still defers: this sits inside the
 * quiet-run path only.
 *
 * The ceiling is re-measured too, on any run, for a lint whose quiet time
 * says it could not be the job (quiet * MARGIN under the ceiling): run 22733
 * reddened main on a 16.6s lint at 127s under a 2.7x load. One the snapshot
 * does not know, or whose quiet time is within the margin, is the job and
 * fails on the first measurement.
 *
 * `rerun(name)` resolves to the lint's wall time in ms when run alone.
 */
/** THE QUIET TIME OF THE PATH A LINT TOOK. A lint with a fast path and a full fallback (lint:mjs-names-defined:
 *  ~1 s on the files a change touched, 8-14 s on the whole tree when it cannot tell what changed) was judged
 *  against the fast path's time either way, so its fallback went red on time alone on any busy runner (#5175,
 *  16.1 s and 20.9 s, 2026-10-08). It prints `[lint-path] <name>`; that path's recorded time is its budget. */
export function quietFor(results, quietMs = {}, pathMs = {}) {
  const out = { ...quietMs };
  for (const r of results) {
    const p = /^\[lint-path\] (\S+)\s*$/m.exec(r.out ?? "")?.[1];
    if (p && pathMs[r.name]?.[p]) out[r.name] = pathMs[r.name][p];
  }
  return out;
}

export async function judgeRun(results, quietMs = {}, rerun, opts = {}) {
  const ceilingMs = opts.ceilingMs ?? CEILING_MS;
  const margin = opts.margin ?? MARGIN;
  const first = overBudget(results, quietMs, opts);
  // A per-lint budget miss is re-measured on a quiet run only. The CEILING
  // is re-measured on any run, once, for a lint whose own quiet time says it
  // cannot be the job: main went red at 866dc0f4e (run 22733) with every
  // lint passing, when a 2.70x contended run carried scripts-typecheck (16.6s
  // quiet) to 127.3s. A 16s lint at 7.7x is the stall shape the header
  // measures under load, and the only remedy was the re-run button. A lint
  // the snapshot has never heard of, or whose quiet time is already within
  // the margin of the ceiling, IS the job when it crosses it (ci-sink at
  // 151s) and fails without a second look.
  const couldNotBeTheJob = (name) => {
    const q = quietMs[name];
    return !!q && q * margin < ceilingMs;
  };
  const stalled = rerun
    ? first.over.filter((r) => (r.budgetMs === ceilingMs ? couldNotBeTheJob(r.name) : first.perLint))
    : [];
  if (stalled.length === 0) return { ...first, remeasured: [] };
  const alone = {};
  for (const r of stalled) alone[r.name] = await rerun(r.name);
  const updated = results.map((r) => (r.name in alone ? { ...r, ms: alone[r.name] } : r));
  const final = overBudget(updated, quietMs, opts);
  const stillOver = new Set(final.over.map((r) => r.name));
  const remeasured = stalled.map((r) => ({
    name: r.name,
    pooledMs: r.ms,
    aloneMs: alone[r.name],
    verdict: stillOver.has(r.name) ? "over budget" : "a stall",
  }));
  const pooled = Object.fromEntries(stalled.map((r) => [r.name, r.ms]));
  final.over = final.over.map((r) =>
    r.name in alone ? { ...r, why: `${(pooled[r.name] / 1000).toFixed(1)}s in the pool, ${(alone[r.name] / 1000).toFixed(1)}s alone: ${r.why}` } : r,
  );
  return { ...final, remeasured };
}

/** THE READ BUDGET. Bytes read, unlike seconds, do not move with the machine,
 *  so a lint whose reads grow is caught on the change that grew them rather
 *  than on whichever slow runner it happens to tip over. Two of them turned
 *  main red on time in one day (lint:capabilities re-reading the tree once per
 *  row, lint:pg-readiness reading 3,740 files for eleven), and the
 *  measurement of every lint found a third reading 608 MB a run (#3901).
 *  A lint with a record fails past twice its record or its record + 10 MB,
 *  whichever is more (a CI checkout is not byte-identical to where it was
 *  recorded); one with none fails past NEW_READ_MB, and recording it is the
 *  decision. */
export const READ_FACTOR = 2;
export const READ_SLACK_MB = 10;
export const NEW_READ_MB = 30;
/** The tracked text tree NEW_READ_MB was one whole pass over the source of. */
export const NEW_READ_TREE_MB = 80;
/** A lint's read limit, MB, from its recorded reads (or none), grown with the tree since it was recorded.
 *  SCALED BY THE TREE (2026-10-19): the tracked text tree went from 44.1 MB to 80.0 MB in the three weeks after
 *  the records were taken, the lints' reads by a median 1.6x, and 59 of them stood past 80% of a limit fixed
 *  at their 09-29 size: lint:test-imports-script reached its line and reddened #7020, a pull request it had
 *  nothing to do with. A lint that reads in step with the tree keeps its share; one that reads faster than
 *  the tree is still the change that grew it. `growth` is tree now / tree at record, never below 1. */
export const readLimitMB = (rec, growth = 1) => {
  const g = Number.isFinite(growth) && growth > 1 ? growth : 1;
  if (rec === undefined) return NEW_READ_MB * g;
  return Math.max(rec * g * READ_FACTOR, rec * g + READ_SLACK_MB);
};

/** PURE. Each lint's growth factor: tree now over the tree its reads were recorded against (1 when unknown). */
export const growthOf = (treeNowMB, recordedTreeMB = {}) => (name, recorded = true) => {
  const then = recorded ? recordedTreeMB[name] : NEW_READ_TREE_MB;
  return treeNowMB && then ? treeNowMB / then : 1;
};

/** NEAR THE LINE (2026-10-19). A record from weeks ago and a suite that grows: lint:test-imports-script's 7.1 MB
 *  from 09-29 reached its 17.1 MB limit as tests were added, and #7020 went red on it with no test failing. A
 *  lint whose reads pass NEAR_READ_SHARE of its limit is said before it reddens a pull request it has nothing to
 *  do with. PURE. */
export const NEAR_READ_SHARE = 0.8;
export function nearReadBudget(results, recordedMB = {}, share = NEAR_READ_SHARE, growth = () => 1) {
  return results
    .filter((r) => typeof r.readMB === "number")
    .map((r) => ({ name: r.name, readMB: r.readMB, limitMB: readLimitMB(recordedMB[r.name], growth(r.name, recordedMB[r.name] !== undefined)), recordedMB: recordedMB[r.name] }))
    .filter((r) => r.readMB > r.limitMB * share && r.readMB <= r.limitMB)
    .sort((a, b) => b.readMB / b.limitMB - a.readMB / a.limitMB);
}

export function overReadBudget(results, recordedMB = {}, growth = () => 1) {
  const over = [];
  for (const r of results) {
    if (typeof r.readMB !== "number") continue;
    const rec = recordedMB[r.name];
    const limit = readLimitMB(rec, growth(r.name, rec !== undefined));
    if (r.readMB > limit) {
      over.push({ name: r.name, readMB: r.readMB, limitMB: limit, why: rec === undefined ? `read ${r.readMB.toFixed(1)} MB with no recorded read volume (limit ${Math.round(limit)} MB for a lint without one)` : `read ${r.readMB.toFixed(1)} MB against its recorded ${rec} MB (limit ${limit.toFixed(1)} MB${growth(r.name) > 1 ? `, grown ${growth(r.name).toFixed(2)}x with the tree` : ""})` });
    }
  }
  return over.sort((a, b) => b.readMB - a.readMB);
}
