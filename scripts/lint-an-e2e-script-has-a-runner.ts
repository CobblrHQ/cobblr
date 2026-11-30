#!/usr/bin/env tsx
// An e2e script (e2e/*.mjs, not a library under e2e/lib/ and not a node:test) is named by something that runs or documents it: a workflow, a script, a package entry, a doc or another e2e file; one nothing names is a spec nobody runs, and it is refused.
//
// THE BUG THIS PREVENTS. 152 of 380 e2e scripts were named by nothing, holding 402 of the fixed sleeps a slow runner turns red (2026-11-29, #9822)
//
// THE RULE. Every e2e/**/*.mjs that is not under e2e/lib/ and not a
// *.test.mjs is named, by its file name, in at least one tracked file under
// .forgejo/, scripts/, docs/ or e2e/ (other than itself), a package.json,
// CLAUDE.md or .agents/: the yardstick list, a workflow step, a package
// script, or a doc that says how to run it by hand. A script nothing names is
// run by nobody: it rots unseen, and its sleeps and stale hooks count against
// the rules as if it ran. Name it where it runs, or delete it.
//
// THE BOUNDARY, AND WHICH FALSE POSITIVE DREW IT. A generated list is not a
// runner: e2e/fixed-waits-baseline.json names every file with a sleep, so the
// first count read 43 dead scripts where 152 were; baselines, lint records
// (scripts/lint-durations/) and e2e/walk-durations.json are not read. A
// library (e2e/lib/) is imported, not run. Two runners load scripts by a
// rule, not a name, and the first retirement list deleted their scripts:
// e2e/run-all.mjs (npm test in e2e/) loads every test-*.mjs, and
// e2e/docs-shots/run.mjs loads flows/<flow>.mjs for each flow its manifest
// names. Both are RULE_RUNNERS below; a new loader of that kind joins them.
//
// PROVE IT RED before you trust it green: run it against the real violation
// that motivated it, watch it fail, then fix the violation. A lint that has
// never failed has never been verified.
//
//   npx tsx scripts/lint-an-e2e-script-has-a-runner.ts   (pnpm lint an-e2e-script-has-a-runner)
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { repoFiles, repoFilesContaining } from "./lib/repo-files.ts";

/** One offending place. `line` is 1-based for a clickable path:line. */
interface Violation {
  file: string;
  line: number;
  what: string;
}

/** The tree as a lint sees it, a new file not yet committed included (lib/repo-files.ts). */
const tracked = (...paths: string[]): string[] => repoFiles(paths);

/** A script the runners would run: not a library, not a node:test. */
export const isScript = (f: string) => f.startsWith("e2e/") && f.endsWith(".mjs") && !f.startsWith("e2e/lib/") && !f.endsWith(".test.mjs");

/** Generated lists and binaries name files without running them. */
const NOT_A_RUNNER = /(-baseline\.json$|^scripts\/lint-durations\/|walk-durations\.json$|\.(png|jpe?g|webp|gif|mp4|webm|gz|zip|pdf|woff2?)$)/;

/** Runners that find their scripts by a rule rather than by a file name: a
 *  script one of them would load is named by it. Each names its own source,
 *  so a runner that stops being run stops vouching for its scripts. */
const RULE_RUNNERS: { why: string; runs: (f: string) => boolean }[] = [
  // e2e/package.json's test script runs run-all.mjs, which loads every e2e/test-*.mjs.
  { why: "e2e/run-all.mjs loads test-*.mjs (npm test in e2e/)", runs: (f) => /^e2e\/test-[^/]+\.mjs$/.test(f) && readFileSync("e2e/package.json", "utf8").includes("run-all.mjs") },
  // e2e/docs-shots/run.mjs loads flows/<flow>.mjs for every flow its manifest names.
  {
    why: "e2e/docs-shots/run.mjs loads the flows its manifest names",
    runs: (f) => {
      const m = /^e2e\/docs-shots\/flows\/([^/]+)\.mjs$/.exec(f);
      if (!m) return false;
      const flows = new Set(((JSON.parse(readFileSync("e2e/docs-shots/manifest.json", "utf8")) as { shots?: { flow?: string }[] }).shots ?? []).map((s) => s.flow));
      return flows.has(m[1]);
    },
  },
];

/** This lint's own source names files in its comments and runs none of them. */
const SELF = "scripts/lint-an-e2e-script-has-a-runner.ts";
const scripts = tracked("e2e").filter(isScript);
const CORPUS_ROOTS = [".forgejo", "scripts", "docs", "e2e", "package.json", "web/package.json", "api/package.json", "CLAUDE.md", ".agents"];
const corpus = tracked(...CORPUS_ROOTS).filter((f) => !NOT_A_RUNNER.test(f) && f !== SELF);
/** The corpus files that name any script at all: one git grep with every name as a fixed pattern, so only
 *  those are read (the whole corpus was 29 of the 30 MB a lint may read). */
function naming(names: string[]): Set<string> {
  if (!names.length) return new Set();
  try {
    const out = execFileSync("git", ["grep", "--untracked", "-l", "-F", ...names.flatMap((n) => ["-e", n]), "--", ...CORPUS_ROOTS], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return new Set(out.split("\n").filter(Boolean));
  } catch (e) {
    if ((e as { status?: number }).status === 1) return new Set();
    throw e;
  }
}
const named0 = naming([...new Set(scripts.map((f) => basename(f)))]);
const texts = new Map<string, string>();
for (const f of corpus) {
  if (!named0.has(f)) continue;
  try {
    if (statSync(f).size < 4 * 1024 * 1024) texts.set(f, readFileSync(f, "utf8"));
  } catch {
    // A file listed but gone from the work tree names nothing.
  }
}

// Code anywhere else that IMPORTS an e2e file runs it as surely as a workflow: two api tests import
// e2e/fixtures/cell-bridge.mjs, and kiosk/stills-workshops.mjs imports two printer fixtures. The first
// retirement read only the corpus above, deleted all three, and run 66727 went red (2026-11-30).
const inCorpus = new Set(corpus);
const importers = new Map<string, string>();
// git picks the files that name a path through /e2e/ (an import from outside reaches it by ../e2e/); only those are read.
for (const f of repoFilesContaining("/e2e/", [])) {
  if (inCorpus.has(f) || !/\.(ts|tsx|mts|cts|mjs|js|cjs)$/.test(f) || /(^|\/)(node_modules|dist)\//.test(f)) continue;
  try {
    if (statSync(f).size >= 4 * 1024 * 1024) continue;
    const text = readFileSync(f, "utf8");
    if (text.includes("e2e/")) importers.set(f, text);
  } catch {
    // A file listed but gone from the work tree imports nothing.
  }
}
const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** PURE. Whether `text` loads `script` (its path from the repo root ends the specifier). */
export const imports = (text: string, script: string) =>
  new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*|\\bimport\\s+|\\brequire\\s*\\(\\s*)["'][^"'\\n]*\\b${esc(script)}["']`).test(text);

const violations: Violation[] = [];
for (const script of scripts) {
  const name = basename(script);
  let named = RULE_RUNNERS.some((r) => r.runs(script)) || [...importers.values()].some((t) => imports(t, script));
  for (const [f, text] of texts) {
    if (f !== script && text.includes(name)) {
      named = true;
      break;
    }
  }
  if (!named) violations.push({ file: script, line: 1, what: "named by no workflow, script, package entry, doc or other e2e file: a spec nobody runs" });
}

if (violations.length) {
  console.error(`lint:an-e2e-script-has-a-runner - ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
  console.error("Name it where it runs (scripts/run-e2e-yardsticks.sh, a workflow step, a package script) or in the doc that says how to run it by hand; or delete it");
  process.exit(1);
}
console.log(`lint:an-e2e-script-has-a-runner OK (${scripts.length} e2e scripts, each named where it runs)`);
