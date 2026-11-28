#!/usr/bin/env tsx
// A link a person types is read through readTypedLink from platform-contract (EditField with type url does), so an address typed without https:// is kept and another scheme is refused plainly; a native url input says why on a link-typed-ok line.
//
// THE BUG THIS PREVENTS. A part's Supplier URL typed on a phone as 'supplier.example/hinges' was refused as Not saved (2026-11-21, #4115)
//
// THE RULE. A native `<input type="url">` leaves the reading to the browser,
// which refuses an address typed without its scheme in its own words. A file
// that renders one reads the value through readTypedLink where it saves, or
// says why on a `link-typed-ok:` line in the six lines above the `<input`.
// A form's link is LinkInput from platform-web (#9708), which reads it as it
// is left; the file that renders one also calls readTypedLink where it
// saves, since Enter submits before the field is left. A hand-made
// `inputMode="url"` text input is judged as a native one. A server address
// is AddressInput, read by readServerAddress (#9792); its file saves it
// through serverAddressToSave, readServerAddress or credentialsToSave, or says
// on a `server-address-ok:` line who does. EditField with type
// "url" reads through readTypedLink itself, so a record's link field passes
// as it is.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. Only an input whose type is
// the literal "url" (or a text input asking for the url keyboard) is judged,
// each one on its own: a file that reads one link through readTypedLink is no
// pass for its other native link inputs (#9708); a field list that hands a renderer a type is
// that renderer's to read. Tests are not judged.
//
// PROVE IT RED before you trust it green: run it against the real violation
// that motivated it, watch it fail, then fix the violation. A lint that has
// never failed has never been verified.
//
//   npx tsx scripts/lint-a-typed-link-is-read-as-one.ts   (pnpm lint a-typed-link-is-read-as-one)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isEmbeddedPayload } from "./lib/embedded-payloads.mjs";
import { onlyChanged } from "./lib/lint-only-files.ts";

const ROOTS = ["web/src", "modules", "packages/platform-web/src"];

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
    else if (/\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) && !isEmbeddedPayload(p)) yield p;
  }
}

function check(file: string, src: string): Violation[] {
  // LinkInput is the one link input; it reads every value through readTypedLink.
  if (file === "packages/platform-web/src/LinkInput.tsx") return [];
  const reads = /\breadTypedLink\(/.test(src);
  const lines = src.split("\n");
  const out: Violation[] = [];
  // AddressInput is a LinkInput that reads with readServerAddress; its forms are judged below.
  if (!reads && !/\bread=\{readServerAddress\}/.test(src)) {
    for (const m of src.matchAll(/<LinkInput\b/g)) {
      out.push({ file, line: src.slice(0, m.index!).split("\n").length, what: "a LinkInput whose form saves without readTypedLink: an address submitted with Enter is saved as typed" });
    }
  }
  if (!/\b(serverAddressToSave|readServerAddress|credentialsToSave)\(/.test(src) && !/server-address-ok: \S/.test(src)) {
    for (const m of src.matchAll(/<AddressInput\b/g)) {
      out.push({ file, line: src.slice(0, m.index!).split("\n").length, what: "an AddressInput whose form saves without serverAddressToSave: an address submitted with Enter is saved as typed" });
    }
  }
  for (const m of src.matchAll(/<input\b/g)) {
    const at = m.index!;
    let depth = 0, end = at + 6;
    for (; end < src.length; end++) {
      const ch = src[end];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      else if (depth === 0 && ch === ">") break;
    }
    const tag = src.slice(at, end);
    if (!/\btype="url"/.test(tag) && !/\binputMode="url"/.test(tag)) continue;
    const line = src.slice(0, at).split("\n").length;
    if (/link-typed-ok: \S/.test(lines.slice(Math.max(0, line - 7), line).join("\n"))) continue;
    out.push({ file, line, what: "a native link input: an address typed without https:// is refused in the browser's words" });
  }
  return out;
}

const violations: Violation[] = [];
// The pre-push run hands a per-file lint only the change's files (lib/lint-only-files.ts); CI checks the whole tree.
for (const root of ROOTS) for (const file of walk(root)) if (onlyChanged(file)) violations.push(...check(file, readFileSync(file, "utf8")));

if (violations.length) {
  console.error(`lint:a-typed-link-is-read-as-one - ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
  console.error("Read it through readTypedLink (@cobblr/platform-contract/typed-link) where it saves, or EditField with type \"url\"; or // link-typed-ok: <why> above the input");
  process.exit(1);
}
console.log(`lint:a-typed-link-is-read-as-one OK`);
