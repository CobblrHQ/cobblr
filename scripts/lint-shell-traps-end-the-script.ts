#!/usr/bin/env tsx
// A shell trap on INT, TERM or HUP ends the script, because bash runs the handler and then carries on: a rig the reaper stopped kept waiting for its boot line.
//
// THE BUG THIS PREVENTS. 2026-11-29: the rig reaper TERMed a throwaway rig, its trap cleaned up and returned, and the script waited up to 4 more minutes on a dead api
//
// THE RULE. A `trap` line that names INT, TERM or HUP must end the script on
// that signal. It passes when its handler says `exit`, calls a function in the
// same file whose body says `exit`, ignores the signal ('') or resets it (-).
// A handler that genuinely must return (a script that catches a signal to
// keep going on purpose) says why on the line: `# TRAP-RETURNS: <why>`.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. scripts/dev-rig/pr-image.sh
// traps TERM with `stop 143`, a function of its own that exits with the code
// it is given: a handler that calls an exiting function passes. A trap on
// EXIT alone is not judged: the script is ending anyway.
//
// PROVE IT RED: scripts/throwaway-rig.sh's `trap 'cleanup; rm -rf ...' EXIT
// INT TERM` was the violation; it failed here before its handler exited.
//
//   npx tsx scripts/lint-shell-traps-end-the-script.ts   (pnpm lint shell-traps-end-the-script)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isEmbeddedPayload } from "./lib/embedded-payloads.mjs";
import { onlyChanged } from "./lib/lint-only-files.ts";

/** Where the rule bites. Keep it narrow: a lint over the whole repo judges
 *  files whose authors never heard of it. */
const ROOTS = ["scripts", "deploy", "docker"];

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
    else if (/\.(sh|bash)$/.test(name) && !isEmbeddedPayload(p)) yield p;
  }
}

const SIGNALS = /\b(?:SIG)?(?:INT|TERM|HUP)\b/;
const TRAP = /^\s*trap\s+(?:'([^']*)'|"([^"]*)"|(\S+))\s+(.+?)\s*(?:#.*)?$/;

/** The bodies of the shell functions a file defines, by name. */
function functions(lines: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{(.*)$/.exec(lines[i] ?? "");
    if (!m) continue;
    let body = m[2] ?? "";
    // A one-line function closes on its own line; else read to the closing brace at the start of a line.
    if (!/\}\s*;?\s*$/.test(body)) for (let j = i + 1; j < lines.length && !/^\s*\}/.test(lines[j] ?? ""); j++) body += "\n" + (lines[j] ?? "");
    out.set(m[1]!, body);
  }
  return out;
}

/** The check. Return every violation in one file; an empty array is a pass. */
export function check(file: string, src: string): Violation[] {
  const out: Violation[] = [];
  const lines = src.split("\n");
  const fns = functions(lines);
  const exits = (code: string) => /\bexit\b/.test(code) || [...fns].some(([name, body]) => new RegExp(`(^|[;&|\\s])${name}(\\s|;|$)`).test(code) && /\bexit\b/.test(body));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/#\s*TRAP-RETURNS:\s*\S/.test(line)) continue;
    const m = TRAP.exec(line);
    if (!m) continue;
    const handler = m[1] ?? m[2] ?? m[3] ?? "";
    const signals = m[4] ?? "";
    if (!SIGNALS.test(signals)) continue;
    if (handler === "" || handler === "-" || exits(handler)) continue;
    out.push({ file, line: i + 1, what: `trap '${handler.slice(0, 60)}' on ${signals.trim()} returns, so the script carries on after the signal` });
  }
  return out;
}

const violations: Violation[] = [];
// The pre-push run hands a per-file lint only the change's files (lib/lint-only-files.ts); CI checks the whole tree.
for (const root of ROOTS) for (const file of walk(root)) if (onlyChanged(file)) violations.push(...check(file, readFileSync(file, "utf8")));

if (violations.length) {
  console.error(`lint:shell-traps-end-the-script - ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
  console.error("exit in the handler (trap 'cleanup; exit 143' TERM), or keep cleanup on EXIT and trap 'exit 143' TERM");
  process.exit(1);
}
console.log(`lint:shell-traps-end-the-script OK`);
