// A vitest reporter that names a unit case using most of its budget on a quiet box (#9832).
//
// A case that takes 3.7 s of a 5 s budget passes every quiet run, then times
// out on every loaded one: it reddened pushes and sets and read as a broken
// change, while nothing in it was wrong (the offline-write cases, 2026-11-29).
// So on a quiet box, the only place a case's time says anything about the
// case, one over SHARE of its budget is named in the run's output. A timing
// measure never fails CI or a merge set (it would be a flake of its own): only
// a deliberate quiet-box audit, COBBLR_NEAR_BUDGET_AUDIT=1, fails on the list
// (NEAR_BUDGET_OUT) and keeps it in one issue (near-budget-issue.mjs). The fix:
// warm what the case loads in a beforeAll, or give its file its own budget with
// worn() from scripts/lib/load-factor.mjs. A file that sets its own budget has
// chosen it, so its cases are left to that budget.
//
// The pure half, nearBudgetFromTasks, is what the test proves.

import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { loadPerCore } from "./load-factor.mjs";

/** Over this share of its budget, a case is near it. */
export const SHARE = 0.6;
/** At most this load per core when the run starts, the box is quiet. Read at the start only, as the
 *  config reads its load factor: a full suite loads the box itself (2.1 at its start, 20 at its end,
 *  2026-11-29), so a quiet end would never be seen. */
export const QUIET_PER_CORE = 0.5;

/**
 * @param {any[]} files vitest's finished files
 * @param {{ budgetMs: number, quiet: boolean, hasOwnBudget: (file: string) => boolean, root?: string }} o
 * @returns {string[]}
 */
export function nearBudgetFromTasks(files, { budgetMs, quiet, hasOwnBudget, root = process.cwd() }) {
  if (!quiet || !(budgetMs > 0)) return [];
  const out = [];
  for (const f of files ?? []) {
    const raw = String(f.filepath ?? f.name ?? "");
    if (hasOwnBudget(raw)) continue;
    const file = raw.startsWith("/") ? relative(root, raw) : raw;
    const walk = (task, path) => {
      const name = task.name ? [...path, task.name] : path;
      if (task.type === "test") {
        const ms = Math.round(task.result?.duration ?? 0);
        if (ms > budgetMs * SHARE) out.push(`${file} > ${name.join(" > ")}: ${ms} ms of its ${budgetMs} ms budget on a quiet box`);
        return;
      }
      for (const t of task.tasks ?? []) walk(t, name);
    };
    for (const t of f.tasks ?? []) walk(t, []);
  }
  return out;
}

/** A file names its own budget with worn() (lint:test-timeout-worn holds every per-test timeout to it). */
function ownsItsBudget(file) {
  try {
    return /\bworn\(/.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

const quietNow = () => {
  const p = loadPerCore();
  return p !== null && p <= QUIET_PER_CORE;
};

export default class NearBudgetReporter {
  constructor() {
    this.quietAtStart = quietNow();
    this.budgetMs = 0;
  }
  onInit(ctx) {
    this.budgetMs = ctx?.config?.testTimeout ?? 0;
  }
  onFinished(files = []) {
    const lines = nearBudgetFromTasks(files, { budgetMs: this.budgetMs, quiet: this.quietAtStart, hasOwnBudget: ownsItsBudget });
    const out = process.env.NEAR_BUDGET_OUT;
    if (out) writeFileSync(out, lines.map((l) => `${l}\n`).join(""));
    if (!lines.length) return;
    process.stdout.write(`\n!! ${lines.length} case(s) used over ${SHARE * 100}% of their budget on a quiet box, so a busy one times them out (#9832). Warm what they load in a beforeAll, or give the file its own worn() budget:\n`);
    for (const l of lines) process.stdout.write(`!!   ${l}\n`);
  }
}
