#!/usr/bin/env tsx
// Every assistant read of the workspace's kinds asks as its person (KINDS_AS_THEIR_READER), so a model is never offered a field hidden from them.
//
// THE BUG THIS PREVENTS. Cobb and every MCP connection read GET /entity-kinds without readable_by=me, so a member's assistant was offered a cost-scoped field the member could not see (#7921, 2026-11-30).
//
// THE RULE. In the assistant's code (the shared tool registry and core-ai),
// a path to /entity-kinds written as a string is a violation: the read goes
// through KINDS_AS_THEIR_READER, which asks `readable_by=me`. The one
// definition of that constant passes, and so does a line that says why it
// reads the whole shape on a `// kinds-whole-shape: <why>` comment. Comments
// and tests are not judged.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. api.ts names "/entity-kinds"
// in a comment explaining workspace-relative paths: it reads nothing, so lines
// that are comments are skipped. Nothing else has tested the boundary yet.
//
// PROVE IT RED before you trust it green: run it against the real violation
// that motivated it, watch it fail, then fix the violation. A lint that has
// never failed has never been verified.
//
//   npx tsx scripts/lint-assistant-reads-kinds-as-its-person.ts   (pnpm lint assistant-reads-kinds-as-its-person)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isEmbeddedPayload } from "./lib/embedded-payloads.mjs";
import { onlyChanged } from "./lib/lint-only-files.ts";

/** Where the rule bites. Keep it narrow: a lint over the whole repo judges
 *  files whose authors never heard of it. */
const ROOTS = ["packages/workspace-tools/src", "modules/core-ai/src"];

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
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !isEmbeddedPayload(p)) yield p;
  }
}

/** The check. Return every violation in one file; an empty array is a pass. */
function check(file: string, src: string): Violation[] {
  const out: Violation[] = [];
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const code = line.trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) continue;
    // The list of kinds only: "/entity-kinds" ending, or with a query. One
    // kind's own path (/entity-kinds/<id>) is another read, not judged here.
    if (!/["'`]\/entity-kinds(?=["'`?])/.test(line)) continue;
    if (/export const KINDS_AS_THEIR_READER\b/.test(line)) continue;
    if (/\/\/ kinds-whole-shape: \S/.test(line) || /\/\/ kinds-whole-shape: \S/.test(lines[i - 1] ?? "")) continue;
    out.push({ file, line: i + 1, what: "reads /entity-kinds without asking as its person (readable_by=me)" });
  }
  return out;
}

const violations: Violation[] = [];
// The pre-push run hands a per-file lint only the change's files (lib/lint-only-files.ts); CI checks the whole tree.
for (const root of ROOTS) for (const file of walk(root)) if (onlyChanged(file)) violations.push(...check(file, readFileSync(file, "utf8")));

if (violations.length) {
  console.error(`lint:assistant-reads-kinds-as-its-person - ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
  console.error("request KINDS_AS_THEIR_READER from @cobblr/workspace-tools instead of a bare /entity-kinds path");
  process.exit(1);
}
console.log(`lint:assistant-reads-kinds-as-its-person OK`);
