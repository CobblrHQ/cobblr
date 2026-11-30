#!/usr/bin/env tsx
// A relative import that names a .mjs or .cjs file names one in the tree, so a file is never retired while something still loads it.
//
// THE BUG THIS PREVENTS. #9840 retired 146 e2e scripts nothing runs, with the
// fixtures only they read. Three of those fixtures were still imported: by two
// api tests (run 66727 went red on 2026-11-30) and by kiosk/stills-workshops.mjs,
// which no suite runs, so that one would have broken silently until the next
// person filmed the workshops.
//
// THE RULE. Every `import … from "./x.mjs"`, `import "./x.mjs"`, `import("./x.mjs")`
// and `require("./x.cjs")` whose specifier starts with "." and ends in .mjs or .cjs
// names a file in the working tree's file list (tracked, or new and not ignored),
// or its .mts/.cts source. A ".js" import is left to typecheck, which resolves it
// to its .ts source in every file it checks; reading every one cost 63 MB a run.
// A build output passes when it is under one of BUILT_FROM's outputs
// (scripts/lib/verdict-cache.mjs, the nesting solver's wasm package), or when the
// import's line says what makes it: `// IMPORT-MADE-AT-BUILD: <what makes it>`.
// An import written as text (inside a template or a quoted string: a generator's
// output, a test's sample) is not a load and is not judged.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. Only specifiers that name their
// extension: an extensionless import ("./helpers") resolves through tsconfig and
// bundler rules this does not reimplement, and typecheck already refuses a
// missing one in the files it checks. The lint's value is the files typecheck
// never sees: .mjs scripts, fixtures and kiosk tools. A specifier built at run time
// (a template string, a variable) is not read.
//
//   npx tsx scripts/lint-a-relative-import-names-a-file-that-is-there.ts   (pnpm lint a-relative-import-names-a-file-that-is-there)
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { isEmbeddedPayload } from "./lib/embedded-payloads.mjs";
import { repoFiles, repoFilesContaining } from "./lib/repo-files.ts";
import { BUILT_FROM } from "./lib/verdict-cache.mjs";

interface Violation {
  file: string;
  line: number;
  what: string;
}

const CODE = /\.(ts|tsx|mts|cts|mjs|js|cjs)$/;
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(["'])(\.{1,2}\/[^"'`\s]+\.(?:mjs|cjs))\1/g;

/** PURE. Whether `spec`, imported by `file`, names a file in `files`. */
export function resolves(file: string, spec: string, files: Set<string>): boolean {
  const target = posix.normalize(posix.join(posix.dirname(file), spec));
  if (files.has(target)) return true;
  // A known build output (the nesting solver's wasm package), the same list the test cache keys by its sources.
  if (BUILT_FROM.some(([out]) => target.startsWith(out))) return true;
  if (target.endsWith(".js")) return files.has(target.replace(/\.js$/, ".ts")) || files.has(target.replace(/\.js$/, ".tsx"));
  if (target.endsWith(".mjs")) return files.has(target.replace(/\.mjs$/, ".mts"));
  if (target.endsWith(".cjs")) return files.has(target.replace(/\.cjs$/, ".cts"));
  return false;
}

/** PURE. Every import in `src` (the file `file`) that names a file not in `files`. */
export function check(file: string, src: string, files: Set<string>): Violation[] {
  const out: Violation[] = [];
  const lines = src.split("\n");
  // Inside a template string a line is text: the code a generator writes, or a sample a test feeds a
  // lint (`import { x } from "./dep.js"` in a fixture). Only code the file itself runs is judged.
  let inTemplate = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const startedInTemplate = inTemplate;
    if ((line.replace(/\\`/g, "").match(/`/g)?.length ?? 0) % 2 === 1) inTemplate = !inTemplate;
    if (startedInTemplate || line.includes("`")) continue;
    if (/^\s*(\/\/|\*|\/\*)/.test(line) || /\/\/ IMPORT-MADE-AT-BUILD: \S/.test(line)) continue;
    for (const m of line.matchAll(SPEC)) {
      // An import written inside a quoted string is a sample, not a load.
      const before = line.slice(0, m.index).replace(/\\./g, "");
      if ((before.match(/"/g)?.length ?? 0) % 2 === 1 || (before.match(/'/g)?.length ?? 0) % 2 === 1) continue;
      if (!resolves(file, m[2]!, files)) out.push({ file, line: i + 1, what: `imports ${m[2]}, which is not in the tree` });
    }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("lint-a-relative-import-names-a-file-that-is-there.ts")) {
  const files = new Set(repoFiles());
  // git picks the files that name a .mjs or .cjs at all; only those are read.
  const candidates = new Set([...repoFilesContaining(".mjs", []), ...repoFilesContaining(".cjs", [])]);
  const violations: Violation[] = [];
  for (const file of candidates) {
    if (!CODE.test(file) || /(^|\/)(node_modules|dist)\//.test(file) || isEmbeddedPayload(file)) continue;
    let src: string;
    try {
      src = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    violations.push(...check(file, src, files));
  }
  if (violations.length) {
    console.error(`lint:a-relative-import-names-a-file-that-is-there - ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
    console.error("restore the file, or change the import (a build output says so: // IMPORT-MADE-AT-BUILD: <what makes it>)");
    process.exit(1);
  }
  console.log(`lint:a-relative-import-names-a-file-that-is-there OK (${files.size} files)`);
}
