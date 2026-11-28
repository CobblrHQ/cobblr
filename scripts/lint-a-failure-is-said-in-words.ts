#!/usr/bin/env tsx
// A failure shown to a person is said through errorSentence or deviceRefusal from platform-web, never as String(err) or a raw error message, so a browser's refusal or a program's mistake never reaches the screen as developer text.
//
// THE BUG THIS PREVENTS. The scan page showed NotReadableError: Could not start video source as its camera error; about 300 places turned an error into text with String(err) (2026-11-28, #9795)
//
// THE RULE. On a page (web/src, platform-web, a module's src/ui or src/web),
// String(err) and (err as Error).message are refused: a failure reaches the
// person through errorSentence (a write or a read; the server's own sentence)
// or deviceRefusal (the camera, Bluetooth, serial, NFC, a file). A line that
// only logs the error passes. A line that reads the raw text to match on it,
// and shows nothing, says why on a `failure-text-ok:` line on it or above it.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. The serial port's
// "already open" check reads the raw text only to match it: that drew the
// failure-text-ok opt-out. A module's server code (src/api, src/services) is
// not judged: it answers in JSON through its route's own refusal, and its
// String(err) were the first false positives (about 190 of 819).
//
// PROVE IT RED before you trust it green: run it against the real violation
// that motivated it, watch it fail, then fix the violation. A lint that has
// never failed has never been verified.
//
//   npx tsx scripts/lint-a-failure-is-said-in-words.ts   (pnpm lint a-failure-is-said-in-words)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isEmbeddedPayload } from "./lib/embedded-payloads.mjs";
import { onlyChanged } from "./lib/lint-only-files.ts";

/** Where the rule bites. Keep it narrow: a lint over the whole repo judges
 *  files whose authors never heard of it. */
const ROOTS = ["web/src", "packages/platform-web/src", "modules"];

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

/** Ways an error becomes text without a reader: String(err), and
 *  (err as Error).message. A line that only logs it (console, report) is not
 *  shown to anyone. */
const RAW = /\bString\((?:e|err|error|ex|reason|cause)\)|\((?:e|err|error|ex)\s+as\s+Error\)\.message/;
const ONLY_LOGGED = /\bconsole\.|\breport[A-Z]\w*\(|\blog(?:Error|Warn)?\(|^\s*(?:\/\/|\*)/;

/** A line that reads the raw text for a reason (matched, never shown) says
 *  so on a `failure-text-ok:` line on it or just above it. */
const OK = /failure-text-ok: \S/;

function rawLines(src: string): number[] {
  const lines = src.split("\n");
  const out: number[] = [];
  lines.forEach((line, i) => {
    if (RAW.test(line) && !ONLY_LOGGED.test(line) && !OK.test(line) && !OK.test(lines[i - 1] ?? "")) out.push(i + 1);
  });
  return out;
}

function check(file: string, src: string): Violation[] {
  return rawLines(src).map((line) => ({ file, line, what: "an error turned into text raw: a browser's or a program's words reach the person" }));
}

const violations: Violation[] = [];
// The pre-push run hands a per-file lint only the change's files (lib/lint-only-files.ts); CI checks the whole tree.
// A module's server code answers in JSON through its route's own refusal; only its pages are shown.
const shown = (file: string) => !file.startsWith("modules/") || /^modules\/[^/]+\/src\/(ui|web)\//.test(file);
for (const root of ROOTS) for (const file of walk(root)) {
  if (!shown(file)) continue;
  if (onlyChanged(file)) violations.push(...check(file, readFileSync(file, "utf8")));
}

if (violations.length) {
  console.error(`lint:a-failure-is-said-in-words - ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
  console.error("errorSentence(e) for a write or a read; deviceRefusal(e, door) for the camera, Bluetooth, serial, NFC, a file or the clipboard");
  process.exit(1);
}
console.log(`lint:a-failure-is-said-in-words OK`);
