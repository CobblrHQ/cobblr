#!/usr/bin/env tsx
// A file that reads activity lines' diffs takes them through readableHistory before a person sees them, because an edit's line keeps the record's whole earlier row: what I did and the data export handed a member the fields hidden from them.
//
// THE BUG THIS PREVENTS. 2026-11-29: /me/activity and the personal export returned activity diffs raw, version_before and all, while only the workspace feed filtered them for their reader
//
// THE RULE. A source file that reads activity_log and selects its diff (a
// "diff" or "a.diff" column, or selectAll on the table) hands those diffs to
// a person only through readableHistory (api/src/platform/readable-history.ts),
// which leaves out what that person may not read and never the earlier row. A
// read that never reaches a person (the stale-edit check, a ledger's own
// arithmetic, the operator's cross-workspace feed) says why on a
// `// history-raw: <why>` line in the file.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. The scan is discovered, the
// exemptions curated: every file is judged by what it reads, and each raw read
// is named in its own file with its reason, so a new door that reads the log is
// judged the day it lands. A file that writes the log (activity.ts,
// activity-trace.ts) selects no diff and is not judged.
//
// PROVE IT RED: routes/me.ts (/me/activity) and platform/personal-export.ts
// read the diff raw; both failed here before they called readableHistory.
//
//   npx tsx scripts/lint-activity-diffs-are-read-for-their-reader.ts   (pnpm lint activity-diffs-are-read-for-their-reader)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isEmbeddedPayload } from "./lib/embedded-payloads.mjs";
import { onlyChanged } from "./lib/lint-only-files.ts";

/** Where the rule bites. Keep it narrow: a lint over the whole repo judges
 *  files whose authors never heard of it. */
const ROOTS = ["api/src", "modules"];

/** One offending place. `line` is 1-based for a clickable path:line. */
interface Violation {
  file: string;
  line: number;
  what: string;
}

function* walk(dir: string): Generator<string> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    // An embedded payload (a base64 build) holds no code to judge and is megabytes.
    else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name) && !/\/ui\//.test(p) && !isEmbeddedPayload(p)) yield p;
  }
}

const READS_LOG = /["'`]activity_log(?:\s+as\s+\w+)?["'`]/;
// A select of the diff column: in a select list (one line or many) or on its own.
const SELECTS_DIFF = /\.select\(\s*(?:\[[^\]]*?)?["'`](?:\w+\.)?diff(?:\s+as\s+\w+)?["'`]/;
const SELECTS_ALL = /selectFrom\(\s*["'`]activity_log(?:\s+as\s+\w+)?["'`]\s*\)[\s\S]{0,200}?\.selectAll\(/;

/** The check. Return every violation in one file; an empty array is a pass. */
export function check(file: string, src: string): Violation[] {
  if (!READS_LOG.test(src)) return [];
  if (/\breadableHistory\(/.test(src) || /\/\/\s*history-raw:\s*\S/.test(src)) return [];
  const sel = SELECTS_DIFF.exec(src);
  if (sel) return [{ file, line: src.slice(0, sel.index + sel[0].length).split("\n").length, what: "reads activity lines' diffs and hands them on without readableHistory" }];
  const all = SELECTS_ALL.exec(src);
  if (all) return [{ file, line: src.slice(0, all.index).split("\n").length, what: "reads whole activity lines, diffs and all, without readableHistory" }];
  return [];
}

// Run as a command only; its test imports check().
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const violations: Violation[] = [];
  // The pre-push run hands a per-file lint only the change's files (lib/lint-only-files.ts); CI checks the whole tree.
  for (const root of ROOTS) for (const file of walk(root)) if (onlyChanged(file)) violations.push(...check(file, readFileSync(file, "utf8")));

  if (violations.length) {
    console.error(`lint:activity-diffs-are-read-for-their-reader - ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
    console.error("pass the rows through readableHistory(orgId, viewer, rows) from api/src/platform/readable-history.ts, or say why the read never reaches a person on a // history-raw: <why> line");
    process.exit(1);
  }
  console.log(`lint:activity-diffs-are-read-for-their-reader OK`);
}
