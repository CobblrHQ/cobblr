#!/usr/bin/env tsx
// A producer passes a durable delivery or explains locally why losing its event is acceptable.
// An emit after a saved write cannot recover a stop between those two calls.
// Ordinary emits, including autocommit and afterCommit callbacks, are judged;
// an outbox dispatch with its third argument is the intentional boundary.
// No grandfathered safe-loss claims: the empty baseline exempts nothing.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { onlyChanged } from "./lib/lint-only-files.ts";
import { unkeptProducers } from "./lib/producer-event-policy.ts";

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") || name === "node_modules" || name === "dist") continue;
    const file = join(dir, name);
    if (statSync(file).isDirectory()) yield* walk(file);
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) yield file;
  }
}
const violations: string[] = [];
for (const root of ["modules", "api/src"]) for (const file of walk(root)) {
  if (!onlyChanged(file)) continue;
  for (const issue of unkeptProducers(file, readFileSync(file, "utf8"))) {
    violations.push(`${file}:${issue.line} ${issue.event}: keep the event with its write, or add event-loss-ok: <why loss is acceptable> at this emit`);
  }
}
if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else console.log("lint:producer-events-kept OK");
