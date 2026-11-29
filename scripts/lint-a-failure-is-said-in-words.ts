#!/usr/bin/env tsx
// A failure shown to a person is said through errorSentence or deviceRefusal from platform-web, never as a caught value's .message or String(), so a browser's refusal or a program's mistake never reaches the screen as developer text.
//
// THE BUG THIS PREVENTS. The scan page showed NotReadableError: Could not start video source as its camera error; about 300 places turned an error into text with String(err) (2026-11-28, #9795)
//
// THE RULE. On a page (web/src, platform-web, a module's src/ui or src/web),
// a caught value's text is refused, whatever it is called and however it is
// spelled: its .message, or String() of it, inside the catch block or the
// handler (onError, .catch, a function taking `e: unknown`) that caught it.
// A failure reaches the person through errorSentence (a write or a read; the
// server's own sentence) or deviceRefusal (the camera, Bluetooth, serial,
// NFC, a file). A line that only logs the error passes, as does one that
// wraps it in a new error and throws it on. A line that reads the raw text to
// match on it, and shows nothing, says why on a `failure-text-ok:` line on it
// or above it.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. The serial port's
// "already open" check reads the raw text only to match it: that drew the
// failure-text-ok opt-out. A module's server code (src/api, src/services) is
// not judged: it answers in JSON through its route's own refusal, and its
// String(err) were the first false positives (about 190 of 819). Until #9806
// the rule knew two spellings, and `e instanceof Error ? e.message : "..."`
// read a browser's "Failed to fetch" onto the screen offline; it now follows
// the caught value. A name means the caught value only in its own scope:
// `String(v)` formatting a field's value and `e.message` on an import's row
// were the false positives that drew that line.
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

/** The values a file catches, whatever it calls them: a catch's binding, a
 *  promise's .catch, a mutation's onError, a handler that takes `unknown`.
 *  Since #9806 the rule follows these names, not a spelling: `e instanceof
 *  Error ? e.message : "..."` showed a browser's "Failed to fetch" offline,
 *  and #9795's spelling-based rule never saw it. */
const CAUGHT = [
  /\bcatch\s*\(\s*(\w+)/g,
  /\.catch\(\s*(?:async\s*)?\(?\s*(\w+)/g,
  /\bon(?:Error|Failure|Fail)\s*[:=(]\s*(?:async\s*)?\(?\s*(\w+)/g,
  // A handler that takes `unknown` under an error's name; `(v: unknown)` formats a value.
  /\(\s*(e|err|error|ex|reason|cause|failure|problem)\s*:\s*unknown\s*[,)]/g,
  /\(\s*(\w+)\s*:\s*(?:Error|ApiError|DOMException)\s*[,)]/g,
];
/** Each caught value with the stretch of source it lives in: a catch's
 *  block, a handler's body. A name only means the caught value there: `e` is
 *  an event and `v` a field's value elsewhere in the same file. */
function caughtScopes(src: string): { name: string; from: number; to: number }[] {
  const depthAt: number[] = new Array(src.length + 1);
  let d = 0;
  for (let i = 0; i < src.length; i++) {
    depthAt[i] = d;
    const c = src[i];
    if (c === "(" || c === "[" || c === "{") d++;
    else if (c === ")" || c === "]" || c === "}") d--;
  }
  depthAt[src.length] = d;
  const out: { name: string; from: number; to: number }[] = [];
  for (const re of CAUGHT) for (const m of src.matchAll(re)) {
    const name = m[1];
    if (!name || name === "_") continue;
    const from = m.index!;
    const D = depthAt[from]!;
    let to = src.length;
    for (let i = from + m[0].length; i < src.length; i++) {
      const c = src[i]!;
      const after = c === ")" || c === "]" || c === "}" ? depthAt[i]! - 1 : depthAt[i]!;
      if (after < D) { to = i; break; }
      if (depthAt[i] === D && (c === "," || c === ";")) { to = i; break; }
      if (c === "}" && after === D) { to = i; break; }
    }
    out.push({ name, from, to });
  }
  return out;
}

/** A caught value read as text: its .message, or String() of it. A line that
 *  only logs it (console, report) is not shown to anyone. */
const ONLY_LOGGED = /\bconsole\.|\breport[A-Z]\w*\(|\blog(?:Error|Warn)?\(|^\s*(?:\/\/|\*)/;

/** A line that reads the raw text for a reason (matched, never shown) says
 *  so on a `failure-text-ok:` line on it or just above it. */
const OK = /failure-text-ok: \S/;

/** Wraps the text in an error of its own and throws it on: still a failure,
 *  said where it is caught. */
const RETHROWN = /\bnew \w*Error\(/;

function rawLines(src: string): number[] {
  const lines = src.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  const lineOf = (pos: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const hits = new Set<number>();
  for (const { name, from, to } of caughtScopes(src)) {
    const raw = new RegExp(`\\b${name}\\??\\.message\\b|\\bString\\(\\s*${name}\\s*\\)`, "g");
    for (const m of src.slice(from, to).matchAll(raw)) hits.add(lineOf(from + m.index!));
  }
  return [...hits]
    .filter((i) => {
      const line = lines[i]!;
      return !ONLY_LOGGED.test(line) && !RETHROWN.test(line) && !OK.test(line) && !OK.test(lines[i - 1] ?? "");
    })
    .sort((x, y) => x - y)
    .map((i) => i + 1);
}

function check(file: string, src: string): Violation[] {
  return rawLines(src).map((line) => ({ file, line, what: "a caught value's text reaches the person raw: a browser's or a program's words" }));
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
