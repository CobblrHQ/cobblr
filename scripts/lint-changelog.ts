// Guard: a FEATURE must record a user-facing changelog entry, so "what's new" is
// systematic (it feeds the /changelog page + the 8pm Discord digest) rather than
// "when an agent remembers".
//
// Multi-agent-safe by design: one changeset FILE per change
// (changelog.d/<slug>.md), never a shared CHANGELOG.md that every parallel PR
// would conflict on. Format:
//
//   changelog.d/<slug>.md
//   ---
//   type: feature        # feature | fix | improvement
//   scope: bundles       # optional
//   announce: true       # optional — opt a MAJOR fix/improvement into the digest too
//   ---
//   One user-facing line. (type: feature → Discord digest; fix/improvement → page only,
//   UNLESS announce: true, which sends the major ones to the digest as well.)
//
// A PR is a "feature" if: a `feat:` commit, a NEW modules/<name>/ dir, or a module
// MINOR-or-MAJOR bump. It SATISFIES the requirement by adding a changelog.d/*.md
// entry — OR (for a bundle feature) bumping a bundles/*.json version, since the
// bundle's own manifest `changelog` already records it. fix:/chore:/docs exempt,
// except a security change, which owes a `type: security` entry whatever its type.
//
// Diffs against main; no-ops with no base. Run: npx tsx scripts/lint-changelog.ts
import { execSync } from "node:child_process";
// plain .mjs module, shared with the docs site's lint
import { lintProse } from "./prose-rules.mjs";
// plain .mjs module, shared with the publisher so this gate and
// the renderer can never disagree about who an entry is for
import { ALL_ENTRY_TYPES, AUDIENCE_TYPES, isInternalChangelogEntry } from "./publish/changelog-filter.mjs";
// plain .mjs module, shared with docs-flush so this gate and the
// release-time splice can never disagree about what "the heading exists" means
import { docsBlurbProblem, findHeadingLine, headingsAlreadyIn, listHeadings, paragraphsAlreadyIn, parseDocsTarget, relinkBlurb, resolveDocsTarget } from "./docs-target.mjs";
import { isSecurityEntry, notSecurityReason, owedEntryMessage, securityReasons } from "./lib/security-changelog.mjs";
import { areaForScope, AREAS_FILE, GUIDE_INDEX } from "./lib/user-guide.mjs";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";

// The archive is ~2,000 entries and grows with every change, so reading all of
// it three times put this lint at 33 MB a run (2026-09-29) and at the edge of
// its read budget on every PR that added an entry. The whole-archive checks
// below need only an entry's frontmatter, so they read that and stop; a docs
// target file is read once however many entries point at it.
/** An entry's frontmatter (between the opening and closing ---), read in
 *  small chunks and no further than its closing fence. */
function frontmatterOf(path: string): string {
  const fd = openSync(path, "r");
  try {
    let text = "";
    const buf = Buffer.alloc(1024);
    for (let pos = 0; ; ) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      text += buf.toString("utf8", 0, n);
      const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (m) return m[1] ?? "";
      if (!text.startsWith("---")) return "";
    }
    return "";
  } finally {
    closeSync(fd);
  }
}
const fileCache = new Map<string, string>();
/** A docs target file, read once however many entries point at it. */
function readOnce(path: string): string {
  let t = fileCache.get(path);
  if (t === undefined) {
    t = readFileSync(path, "utf8");
    fileCache.set(path, t);
  }
  return t;
}

function git(cmd: string): string {
  return execSync(`git ${cmd}`, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}
function tryGit(cmd: string): string | null {
  try {
    return git(cmd);
  } catch {
    return null;
  }
}
function findBase(): string | null {
  for (const ref of ["origin/main", "forgejo/main", "main"]) {
    const mb = tryGit(`merge-base HEAD ${ref}`);
    if (mb) return mb;
  }
  return null;
}

// ── the WHOLE archive's types must be renderable, not just the touched ones ──
// Checking only changed files let 17 entries sit for two months typed `feat`
// (14) and `change` (3). Both are invalid, and nothing failed: the nightly
// renderer falls back to `TYPE_LABEL[t] ?? t`, so they published as cards
// titled literally "feat" and "change", and the forum backfill - which drops
// unknown types outright - left them out of the public history altogether.
// Neither surface complained. The archive is small and this read is cheap, so
// check all of it: a type that no surface can label is a broken entry whenever
// it was written.
{
  const bad: string[] = [];
  for (const f of readdirSync("changelog.d")) {
    if (!f.endsWith(".md") || f === "README.md") continue;
    const fm = frontmatterOf(`changelog.d/${f}`);
    const all = [...fm.matchAll(/^type:\s*(\S+)\s*$/gm)].map((m) => m[1]);
    const t = all[0] ?? "";
    if (!ALL_ENTRY_TYPES.includes(t)) bad.push(`  changelog.d/${f}: type: ${t || "(missing)"}`);
    // A DUPLICATE type: is how 17 entries hid for two months. Every reader here
    // uses its own regex, so one took the first line and another the last, and
    // the two disagreed silently: the nightly rendered a card titled "feat"
    // while a count of the same archive said the types were clean. Whichever
    // line is right, having two is the bug.
    else if (all.length > 1) bad.push(`  changelog.d/${f}: ${all.length} type: lines (${all.join(", ")}) — keep one`);
  }
  if (bad.length) {
    console.error(
      `[lint:changelog] \u2717 ${bad.length} archive entr${bad.length === 1 ? "y has" : "ies have"} a type no surface can render.\n` +
        `  Valid: ${ALL_ENTRY_TYPES.join(", ")}\n${bad.slice(0, 20).join("\n")}` +
        (bad.length > 20 ? `\n  …and ${bad.length - 20} more` : ""),
    );
    process.exitCode = 1;
  }
}

// ── a docs_target must point at a heading that EXISTS in the target file ──
// docs-flush splices the entry's "## docs" body under the docs_target heading;
// when the heading was absent it USED to append a stray "## <heading>" at
// end-of-file, and six orphan sections piled up in USER_GUIDE.md that way (audit
// H5). Now the flush refuses, and this gate catches it at authoring time. Whole
// archive + cheap, like the type check above: a wrong anchor is broken whenever
// it was written, and the entry that carries it is usually NOT the one a given
// PR touches, so a diff-scoped check would never surface the backlog. Published
// entries are skipped — their anchor was already consumed by an earlier flush.
{
  const bad: string[] = [];
  for (const f of readdirSync("changelog.d")) {
    if (!f.endsWith(".md") || f === "README.md") continue;
    const fm = frontmatterOf(`changelog.d/${f}`);
    if (!/^type:\s*feature\s*$/m.test(fm)) continue;
    if (/^docs_published:/m.test(fm)) continue;
    const target = fm.match(/^docs_target:\s*(.+)$/m)?.[1]?.trim();
    if (!target || /^none\s*\(.+\)$/.test(target)) continue;
    const { file, heading, legacy } = resolveDocsTarget(target);
    // The guide is one page per area: an entry still to publish names its
    // area's page, so two features in different areas never edit one file.
    if (target.startsWith(`${GUIDE_INDEX}#`) || target === GUIDE_INDEX) {
      const scope = fm.match(/^scope:\s*(.+)$/m)?.[1]?.trim();
      const page = areaForScope(scope ?? "") ?? (legacy ? file : null);
      bad.push(
        `  changelog.d/${f}: docs_target names ${GUIDE_INDEX}, which is the guide's index. ` +
          (page
            ? `Name the area page instead: docs_target: ${page}#${heading || "<Heading>"}`
            : `Name the page of its area (docs/user-guide/<area>.md#<Heading>); scope "${scope ?? ""}" has no area yet, so add it to ${AREAS_FILE}`),
      );
      continue;
    }
    const tooBig = docsBlurbProblem(file, readFileSync(`changelog.d/${f}`, "utf8").split(/^## docs\s*$/m)[1] ?? "");
    if (tooBig) {
      bad.push(`  changelog.d/${f}: ${tooBig}`);
      continue;
    }
    if (!file.endsWith(".md") || !heading) {
      bad.push(`  changelog.d/${f}: docs_target must be "<path.md>#<Heading>" — got "${target}"`);
      continue;
    }
    if (!existsSync(file)) {
      bad.push(`  changelog.d/${f}: docs_target file not found (${file})`);
      continue;
    }
    if (findHeadingLine(readOnce(file), heading) < 0) {
      bad.push(`  changelog.d/${f}: docs_target heading "${heading}" not found in ${file}`);
      continue;
    }
    // A staged body whose own heading the target already has would publish a
    // second copy of that section; the guide documents it already.
    const { body, missing } = relinkBlurb(file, readFileSync(`changelog.d/${f}`, "utf8").split(/^## docs\s*$/m)[1] ?? "");
    if (missing.length) bad.push(`  changelog.d/${f}: its ## docs links to ${missing.join(", ")}, which is not there`);
    for (const h of headingsAlreadyIn(readOnce(file), body)) {
      bad.push(
        `  changelog.d/${f}: its ## docs adds the heading "${h}", which ${file} already has. ` +
          `Merge anything new into that section and set docs_target: none (documented directly in ${file}, ${h})`,
      );
    }
    const copied = paragraphsAlreadyIn(readOnce(file), body);
    if (copied.length) {
      bad.push(
        `  changelog.d/${f}: ${copied.length} paragraph(s) of its ## docs are already in ${file} ("${copied[0]!.slice(0, 60)}…"). ` +
          `It was published by hand: add docs_published: <today> to its frontmatter, or the flush prints it twice`,
      );
    }
  }
  if (bad.length) {
    // List the real headings of each named file ONCE, so the fix is a copy-paste.
    const files = new Set(
      bad
        .map((b) => b.match(/ not found in (\S+)$/)?.[1])
        .filter((x): x is string => Boolean(x)),
    );
    const menus = [...files]
      .map((file) => `  headings in ${file}:\n${listHeadings(readOnce(file)).map((h) => `    ${h}`).join("\n")}`)
      .join("\n");
    console.error(
      `[lint:changelog] ✗ ${bad.length} entr${bad.length === 1 ? "y has a" : "ies have a"} docs_target docs-flush cannot publish cleanly ` +
        `(a heading that does not exist would mis-file the body; a heading or paragraph that already exists would print it twice):\n${bad.join("\n")}` +
        (menus ? `\n${menus}` : ""),
    );
    process.exit(1);
  }
}

const base = findBase();
if (!base) {
  console.log("[lint:changelog] no base ref (origin/main) — skipping");
  process.exit(0);
}
if (base === tryGit("rev-parse HEAD")) {
  console.log("[lint:changelog] HEAD is the base — nothing to check");
  process.exit(0);
}

const changed = git(`diff --name-only ${base}...HEAD`).split("\n").filter(Boolean);
const subjects = git(`log ${base}..HEAD --format=%s`).split("\n").filter(Boolean);

// ── every touched entry must carry full frontmatter (type + date) ──
// 200+ entries once piled up under "Unreleased" (missing date:) and three
// features never reached the digest (missing type:) — enforce at the gate.
const touchedEntries = changed.filter(
  (f) => /^changelog\.d\/.+\.md$/.test(f) && !f.endsWith("/README.md") && existsSync(f),
);
const malformed: string[] = [];
for (const f of touchedEntries) {
  const raw = readFileSync(f, "utf8");
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  const entryType = fm.match(/^type:\s*(\S+)\s*$/m)?.[1] ?? "";
  if (!ALL_ENTRY_TYPES.includes(entryType)) {
    malformed.push(`${f}: missing/invalid type: — one of ${ALL_ENTRY_TYPES.join(", ")}`);
  }

  // ── who is this FOR? ──
  // The publisher has always had a regex net for maintainer-pipeline entries, but
  // it ran at publish time and silently, so nobody ever saw its verdict. On
  // 2026-08-09 "The automated nightly release works when it runs on the deploy box
  // itself" was announced to Discord and the forum as a user-facing fix, and a
  // build-provenance change went out under "Features". Ask the question HERE,
  // where the author can still answer it.
  if (AUDIENCE_TYPES.USER.includes(entryType)) {
    const entryBody = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
    const entryScope = fm.match(/^scope:\s*(\S+)\s*$/m)?.[1] ?? "";
    if (isInternalChangelogEntry(entryScope, entryBody)) {
      malformed.push(
        `${f}: reads as MAINTAINER plumbing but is typed "${entryType}", so it would be announced\n` +
          `      to every user. Pick the audience:\n` +
          `        type: internal   our own pipeline (release job, CI, dev tooling) — announced nowhere\n` +
          `        type: selfhost   for people running their own instance — its own section in the post\n` +
          `      If it really is user-facing, reword the lead to say what the USER gets.`,
      );
    }
  }
  const dateStr = fm.match(/^date:\s*(\d{4}-\d{2}-\d{2})\s*$/m)?.[1];
  if (!dateStr) {
    malformed.push(`${f}: missing/invalid date: YYYY-MM-DD`);
  } else {
    // A FUTURE date breaks both changelog consumers. The forum poster
    // publishes one post per day and holds a day until it closes, so a
    // mistyped 2026-08-11 on work that shipped today sits unpublished for
    // days; the /changelog page meanwhile sorts it above everything real.
    // Two entries shipped with future dates on 2026-08-07, before this
    // check existed. One day of slack absorbs the genuine timezone case: an
    // author west of UTC writing "today" after CI's clock has rolled over.
    const limit = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    if (dateStr > limit) {
      malformed.push(
        `${f}: date: ${dateStr} is in the future (today is ${new Date().toISOString().slice(0, 10)}) — date an entry the day it ships`,
      );
    }
  }
  // `announce: true` opts a major improvement/fix INTO the Discord digest (features
  // always go). Must be a clean boolean — the digest reads /^true$/i, so `announce: yes`
  // would silently NOT announce. Reject it here rather than let intent evaporate.
  const ann = fm.match(/^announce:\s*(.+)$/m)?.[1]?.trim();
  if (ann !== undefined && !/^(true|false)$/i.test(ann)) malformed.push(`${f}: announce: must be true or false (got "${ann}")`);
}
if (malformed.length) {
  console.error(
    "[lint:changelog] ✗ changelog entries need frontmatter with type: AND date: (else they sit under 'Unreleased' and never reach the digest):\n  " +
      malformed.join("\n  "),
  );
  process.exit(1);
}

// ── no maintainer/infra identifier in a PUBLIC changelog entry ──
// changelog.d is served to users (the /changelog page) AND posted to the public Discord
// digest, but it is EXCLUDED from the git export — so the export's forbidden gate never
// checks it. An internal product name leaked to #new-features 2026-08-04 for exactly
// this reason. The terms are the export gate's own: the shared identity terms plus the manifest's extras,
// through scripts/publish/forbidden.mjs (#6598). Neither ships in the public tree, so there the check is
// skipped (the digest scrub is still the runtime backstop); any other failure to load them is a bug, and throws.
let forbidden: RegExp[] = [];
try {
  const mani = JSON.parse(readFileSync("scripts/publish/manifests/core.json", "utf8")) as { forbidden?: string[] };
  const { forbiddenTerms } = (await import("./publish/forbidden.mjs")) as { forbiddenTerms: (m: { forbidden?: string[] }) => string[] };
  forbidden = forbiddenTerms(mani).map((p) => new RegExp(p, "g"));
} catch (e) {
  const code = (e as NodeJS.ErrnoException).code;
  if (code !== "ENOENT" && code !== "ERR_MODULE_NOT_FOUND") throw e;
}
const idLeaks: string[] = [];
for (const f of touchedEntries) {
  const raw = readFileSync(f, "utf8");
  for (const re of forbidden) {
    re.lastIndex = 0;
    const m = re.exec(raw);
    if (m) {
      idLeaks.push(`${f}: contains "${m[0]}" — an identifier that must not reach the public /changelog + Discord digest`);
      break;
    }
  }
}
if (idLeaks.length) {
  console.error(
    "[lint:changelog] ✗ maintainer/infra identifier in a public changelog entry — reword it (an internal product name becomes its public equivalent, e.g. 'companion app'):\n  " +
      idLeaks.join("\n  "),
  );
  process.exit(1);
}

// ── prose style: entries + their staged docs are USER-FACING writing ──
// The one-liner feeds /changelog + the Discord digest; the ## docs body gets
// spliced verbatim into the public docs at release. Same voice rules as the
// docs site, from ONE table (scripts/prose-rules.mjs). Diff-scoped: only
// entries this push touches are gated; the archive stays as written.
const proseProblems: string[] = [];
for (const f of touchedEntries) {
  for (const h of lintProse(readFileSync(f, "utf8")) as Array<{ line: number; id: string; why: string; excerpt: string }>) {
    proseProblems.push(`${f}:${h.line} [${h.id}] ${h.why}\n      ${h.excerpt}`);
  }
}
if (proseProblems.length) {
  console.error(
    "[lint:changelog] ✗ prose style (rules: scripts/prose-rules.mjs; a genuine false positive can end its line with <!-- prose-ok -->):\n  " +
      proseProblems.join("\n  "),
  );
  process.exit(1);
}


function ver(j: unknown): string | undefined {
  const o = j as { manifest?: { version?: string }; version?: string };
  return o?.manifest?.version ?? o?.version;
}
function minorOrMajor(oldV?: string, newV?: string): boolean {
  if (!oldV || !newV || oldV === newV) return false;
  // A version with fewer parts than expected reads as zeroes rather than as
  // undefined: "2" means 2.0, and a bump away from it is still a bump.
  const [oM = 0, oN = 0] = oldV.split(".").map(Number);
  const [nM = 0, nN = 0] = newV.split(".").map(Number);
  return nM > oM || (nM === oM && nN > oN);
}

// ── a security fix says so in the release notes ──
// A fix needs no entry, so #9216 closed a hole that made a stranger an admin with no line for anyone on an
// older release to read. The rule is lib/security-changelog.mjs.
const owed = securityReasons(changed, subjects);
if (owed.length && !touchedEntries.some((f) => isSecurityEntry(readFileSync(f, "utf8")))) {
  const why = notSecurityReason(git(`log ${base}..HEAD --format=%B%x00`).split("\0"), subjects);
  if (why) {
    console.log(`[lint:changelog] ${owed.join("; ")}: no security entry, because "${why}"`);
  } else {
    console.error(owedEntryMessage(owed, subjects));
    process.exit(1);
  }
}

// ── is this a feature? ──
const reasons: string[] = [];
if (subjects.some((s) => /^feat(\(.+\))?!?:/i.test(s))) reasons.push("a feat: commit");
const seenMod = new Set<string>();
for (const f of changed) {
  const mod = f.match(/^modules\/([^/]+)\//)?.[1];
  if (!mod || seenMod.has(mod)) continue;
  seenMod.add(mod);
  const mt = `modules/${mod}/src/module.ts`;
  const oldMt = tryGit(`show ${base}:${mt}`);
  if (!oldMt) {
    reasons.push(`a new module modules/${mod}`);
    continue;
  }
  if (existsSync(mt) && minorOrMajor(oldMt.match(/version:\s*"([^"]+)"/)?.[1], readFileSync(mt, "utf8").match(/version:\s*"([^"]+)"/)?.[1]))
    reasons.push(`a minor/major bump in modules/${mod}`);
}

if (reasons.length === 0) {
  console.log("[lint:changelog] ✓ no feature detected — no changelog entry required");
  process.exit(0);
}

// ── staged docs: a feature's changeset carries its user docs ──
// Write-at-merge, publish-at-release (docs/design-decisions/staged-docs-pipeline.md):
// every type: feature entry must say where its docs land (docs_target:) and
// carry the prose (## docs) NOW, while the feature is fresh. The flush
// (scripts/docs-flush.mjs) publishes it once the feature is live. Explicitly
// contributor-facing changes opt out with `docs_target: none (<reason>)`.
const docsProblems: string[] = [];
const touchedScopes = new Set<string>();
for (const f of touchedEntries) {
  const raw = readFileSync(f, "utf8");
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? "";
  if (!/^type:\s*feature\s*$/m.test(fm)) continue;
  const scope = fm.match(/^scope:\s*(.+)$/m)?.[1]?.trim();
  if (scope) touchedScopes.add(scope);
  else
    // A feature with no scope can't be routed to the public-docs page it should
    // update: the docs-debt report (docs repo, scripts/sync-docs-debt.mjs) keys
    // off `scope:`, so a scopeless feature lands in an unroutable bucket and its
    // public docs go stale silently. 152 historical entries already did. Checked
    // only on features this PR touches (diff-scoped), so no retroactive breakage.
    docsProblems.push(
      `${f}: type: feature needs a "scope:" (the area, e.g. labels / scan / inventory) — the public docs-debt report routes by it`,
    );
  const target = fm.match(/^docs_target:\s*(.+)$/m)?.[1]?.trim();
  if (!target) {
    docsProblems.push(
      `${f}: missing docs_target: — "<path.md>#<Heading>" (where the docs publish at release) or "none (<reason>)" for contributor-facing changes`,
    );
    continue;
  }
  if (/^none\s*\(.+\)$/.test(target)) continue;
  const hash = target.indexOf("#");
  const path = hash > 0 ? target.slice(0, hash) : target;
  const heading = hash > 0 ? target.slice(hash + 1).trim() : "";
  if (!path.endsWith(".md") || !heading || !existsSync(path)) {
    docsProblems.push(
      `${f}: docs_target must be "<existing .md path>#<heading text>" — got "${target}"`,
    );
  }
  const docsBody = raw.split(/^## docs\s*$/m)[1]?.trim();
  if (!docsBody) {
    docsProblems.push(
      `${f}: type: feature needs a non-empty "## docs" section — write the user docs while the feature is fresh; the flush publishes them when it ships`,
    );
  }
}
if (docsProblems.length) {
  console.error("[lint:changelog] ✗ staged-docs check failed:\n  " + docsProblems.join("\n  "));
  process.exit(1);
}

// Freshness rail (NON-fatal): this feature PR shares a scope with staged
// (unpublished) blurbs it didn't touch — if it changes that feature's
// behavior, the staged docs must change too. A nudge, not a gate: same-scope
// features legitimately coexist.
if (touchedScopes.size > 0) {
  const staged: string[] = [];
  for (const name of readdirSync("changelog.d")) {
    const p = `changelog.d/${name}`;
    if (!name.endsWith(".md") || name === "README.md" || touchedEntries.includes(p)) continue;
    const fm = frontmatterOf(p);
    if (!/^type:\s*feature\s*$/m.test(fm)) continue;
    if (/^docs_published:/m.test(fm)) continue;
    const scope = fm.match(/^scope:\s*(.+)$/m)?.[1]?.trim();
    if (!scope || !touchedScopes.has(scope)) continue;
    // Only now the body: whether this same-scope entry carries staged docs.
    if (!/^## docs\s*$/m.test(readFileSync(p, "utf8"))) continue;
    if (scope) staged.push(`${p} (scope: ${scope})`);
  }
  if (staged.length) {
    console.log(
      "[lint:changelog] note: staged docs blurbs share this PR's scope — if this PR changes that feature's behavior, update their ## docs too:\n  " +
        staged.join("\n  "),
    );
  }
}

// ── satisfied? a changeset file, OR a bundle version bump (manifest changelog covers it) ──
const hasChangeset = touchedEntries.length > 0;
let bundleBumped = false;
for (const f of changed.filter((f) => /^bundles\/[^/]+\.json$/.test(f))) {
  if (!existsSync(f)) continue;
  const oldRaw = tryGit(`show ${base}:${f}`);
  // A new bundle is its own first release: its manifest `changelog` is the entry.
  if (!oldRaw) {
    try {
      const m = JSON.parse(readFileSync(f, "utf8")) as { manifest?: { changelog?: string }; changelog?: string };
      if ((m.manifest?.changelog ?? m.changelog ?? "").trim()) bundleBumped = true;
    } catch {
      /* ignore */
    }
    continue;
  }
  try {
    if (ver(JSON.parse(oldRaw)) !== ver(JSON.parse(readFileSync(f, "utf8")))) bundleBumped = true;
  } catch {
    /* ignore */
  }
}

if (hasChangeset || bundleBumped) {
  console.log(`[lint:changelog] ✓ feature (${reasons.join("; ")}) + ${hasChangeset ? "changelog.d/ entry" : "a bundle changelog bump"}`);
  process.exit(0);
}

console.error(
  `[lint:changelog] ✗ this PR is a feature (${reasons.join("; ")}) but adds no changelog entry.\n` +
    "  Add a user-facing one-liner so it reaches /changelog + the daily digest:\n" +
    "    changelog.d/<slug>.md  (see changelog.d/README.md). type: feature → digest; fix/improvement → page only (add announce: true to send a major one to the digest too).\n" +
    "  (A bundle feature is covered by its manifest `changelog` bump instead.)",
);
process.exit(1);
