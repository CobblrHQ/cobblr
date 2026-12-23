#!/usr/bin/env node
// Writes .forgejo/workflows/ci-main.yml from ci.yml: the same CI, for pushes
// to main, on runner labels only main's pushes use.
//
// WHY. Main's own typecheck and test used to queue behind every pull
// request's, because they asked for the same labels (`light`, `ci-test`).
// The 04:00 release takes the newest GREEN main commit, and on 2026-09-30
// main's runs sat pending behind a 150-job PR queue: the cut nearly skipped a
// day carrying two security fixes. A lane only main uses fixes the order.
// Forgejo 15 does not evaluate `github.*` in `runs-on` (a probe on a pull
// request got the expression's fallback label), so the lane cannot be one
// job switching labels on the event: it is a second workflow. And it is
// GENERATED, so the gate cannot drift into a third hand-kept copy of the
// suite beside ci.yml and ci-tracker.yml's test-full.
//
// A RECHECK DOES NOT RIDE THIS LANE (the direct merge policy, #5738): main plus a pull request whose
// files main changed since its green run, pushed as recheck/<pr>-<head12>, runs ci-recheck.yml on the
// pull request lane's labels (RECHECK below).
//
// What differs from ci.yml, and nothing else:
//   - on: push to main and bisect/** (bisect: one untested merge under a red
//     tip, tested on its own: scripts/ci/red-main-culprit.mjs), with ci.yml's
//     pull_request paths-ignore;
//   - concurrency: one group per ref and commit, never cancelled. A main commit
//     that is no longer the tip when its jobs start stands them down instead
//     (scripts/ci/stand-down-if-superseded.sh), so only main's newest commit is
//     tested, and a red tip names its culprit by testing the merges it skipped;
//   - runs-on: pr-check -> light-main, ci-test -> ci-main.
// `name: CI` stays, so the status contexts stay `CI / typecheck (push)` and
// `CI / test (push)`, which the release, merge-pr and deploy read.
//
// A RULES RE-CHECK (recheck/<pr>-<head>-rules) gets ci.yml's typecheck job alone: RECHECK_RULES below.
//
// THE FAST LANE IS GENERATED HERE TOO (#4343): ci-fast.yml is the same CI for a push to
// fast/<pr> (main plus one critical pull request, pushed by scripts/ci/fast-lane.mjs), on
// labels only the reserved fast runner carries (pr-check -> fast-light, ci-test -> fast-test),
// plus one last job that writes its verdicts onto the pull request's head.
//
//   node scripts/gen-ci-main.mjs           write both
//   node scripts/gen-ci-main.mjs --check   exit 1 if either committed file is stale
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, ".forgejo/workflows/ci.yml");
const OUT = join(ROOT, ".forgejo/workflows/ci-main.yml");
const OUT_FAST = join(ROOT, ".forgejo/workflows/ci-fast.yml");
const OUT_IMPACT = join(ROOT, ".forgejo/workflows/ci-impact.yml");
const OUT_RECHECK = join(ROOT, ".forgejo/workflows/ci-recheck.yml");
const OUT_RECHECK_FIRST = join(ROOT, ".forgejo/workflows/ci-recheck-first.yml");
const OUT_RECHECK_RULES = join(ROOT, ".forgejo/workflows/ci-recheck-rules.yml");
const OUT_RECHECK_FIRST_RULES = join(ROOT, ".forgejo/workflows/ci-recheck-first-rules.yml");

export const LANE = { "pr-check": "light-main", "ci-test": "ci-main" };
export const FAST_LANE = { "pr-check": "fast-light", "ci-test": "fast-test" };

const DEPLOY_STEP = "Deploy if the images are pushed (else the image side deploys)";
export const DEPLOY_JOB = [
  "  # Main's deploy, after its test (gen-ci-main.mjs MAIN.transform): the test job only tests, so it can run on a",
  "  # test-only box. deploy-when-ready.mjs reads the test's verdict and the images' state; whichever side is last deploys.",
  "  deploy:",
  "    runs-on: light-main",
  "    needs: [proven, test]",
  "    if: always() && (github.event_name == 'push' || github.event.inputs.set_tip == 'true') && github.ref_name == 'main'",
  "    timeout-minutes: 10",
  "    steps:",
  "      - uses: https://github.com/actions/checkout@v4",
  "        with:",
  "          fetch-depth: 1",
  "      - name: Deploy if the images are pushed (else the image side deploys)",
  "        continue-on-error: true",
  "        env:",
  "          SHA: ${{ github.sha }}",
  "          REPO: ${{ github.repository }}",
  "          SERVER: ${{ github.server_url }}",
  "          TEST_RESULT: ${{ needs.proven.outputs.proven == '1' && 'success' || needs.test.result }}",
  "          GATE_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
  "          CLOUD_DISPATCH_TOKEN: ${{ secrets.CLOUD_DISPATCH_TOKEN }}",
  "          WATCHTOWER_TOKEN: ${{ secrets.WATCHTOWER_TOKEN }}",
  "          # Moves :latest to this judged commit's images (lib/registry-latest.mjs); lint:registry-token-only-where-it-writes.",
  "          REGISTRY_USER: ${{ github.actor }}",
  "          REGISTRY_TOKEN: ${{ secrets.REGISTRY_TOKEN }}",
  "        run: |",
  "          set -o pipefail",
  "          node scripts/deploy-when-ready.mjs --side test 2>&1 | tee -a /tmp/ci-job.out",
  "      # It moves :latest: what it did is read from the sink, since Forgejo drops a share of job logs (run 55142).",
  "      - name: Ship the job log to the sink (Forgejo has no log API)",
  "        if: always()",
  "        run: |",
  "          [ -s /tmp/ci-job.out ] || echo \"(no output: the job failed before the deploy ran, e.g. checkout)\" > /tmp/ci-job.out",
  "          curl -s --max-time 25 -X POST \\",
  "            -H \"x-ci-run: ${{ github.run_number }}\" \\",
  "            -H \"x-ci-sha: ${{ github.sha }}\" \\",
  "            -H \"x-ci-workflow: ${{ github.workflow }}\" \\",
  "            -H \"x-ci-job: deploy\" \\",
  "            -H \"x-ci-status: ${{ job.status }}\" \\",
  "            -H \"x-ci-ref: ${{ github.ref_name }}\" \\",
  "            --data-binary @/tmp/ci-job.out \\",
  "            http://workshop:8767/ci-log \\",
  "            && echo \"shipped log to sink\" || echo \"(sink POST failed, non-fatal)\"",
];

// A TREE A SET ALREADY PROVED NEEDS NO TEST RUNNER (2026-11-10, #9407). A set lands as a merge with the tree it tested
// (lib/merge-set.mjs), and the test job's dedup saw that pass only once a [ci-main] runner took the job: overnight none
// is free before 12Z, so set 469's land 3bcde7b78 sat built and undeployed from 10:12Z while staging-behind and
// deploy-lag fired. This job asks the same question (lib/already-tested.mjs: the commit's own copied pass, or its
// same-tree parent's) on light-main, where the deploy runs; the test job stands aside on its yes, and the deploy reads
// the yes as the test's pass. Any other answer, or none, runs the suite as before.
export const PROVEN_JOB = [
  "  # A push to main whose exact tree already passed the suite (a set's land, a fast-forward) needs no [ci-main]",
  "  # runner to deploy (gen-ci-main.mjs PROVEN_JOB): the test job stands aside on this job's yes.",
  "  proven:",
  "    runs-on: light-main",
  "    if: github.event_name == 'push' && github.ref_name == 'main'",
  "    timeout-minutes: 10",
  "    outputs:",
  "      proven: ${{ steps.ask.outputs.proven }}",
  "    steps:",
  "      - uses: https://github.com/actions/checkout@v4",
  "        with:",
  "          fetch-depth: 1",
  "      - name: Did this exact tree already pass the suite?",
  "        id: ask",
  "        env:",
  "          GATE_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
  "        run: |",
  "          # Three answers, each decided here (lib/already-tested.mjs): a forge that never answered is `unread`, never \"no\".",
  "          p=$(ALREADY_TESTED_TRIES=8 node scripts/lib/already-tested.mjs \"$GITHUB_SHA\" test) || p=unread",
  "          case \"$p\" in",
  "            1) echo \"${GITHUB_SHA:0:9}'s tree already passed the suite (its own copied run, or its same-tree parent's): no test runner needed\" ;;",
  "            0) echo \"${GITHUB_SHA:0:9}'s tree has no pass yet: the test job runs the suite\" ;;",
  "            *) p=unread",
  "               echo \"::error::${GITHUB_SHA:0:9}: UNREAD. The forge did not answer whether this tree passed (8 tries), which is not 'no pass'.\"",
  "               echo \"  Decided: an unproven tree never deploys, so the test job is queued, and its own check asks again the moment a runner takes it (a pass found then stands it aside in seconds).\" ;;",
  "          esac",
  "          echo \"proven=$p\" >> \"$GITHUB_OUTPUT\"",
];
const TEST_WAITS_ON_PROVEN = ["    needs: [proven]", "    if: always() && needs.proven.outputs.proven != '1'"];
/** PURE. The test job, after its runs-on line, waits on `proven` and stands aside only on its yes. */
function testWaitsOnProven(body) {
  const at = body.findIndex((l, i) => l === "    runs-on: ci-main" && body[i - 1] === "  test:");
  if (at < 0) throw new Error("ci-main has no `test:` job on ci-main for `proven` to gate");
  return [...body.slice(0, at + 1), ...TEST_WAITS_ON_PROVEN, ...body.slice(at + 1)];
}
/** PURE. `proven` goes in just before the test job, with its own blank line. */
function withProvenJob(body) {
  const at = body.indexOf("  test:");
  if (at < 0) throw new Error("ci-main has no `test:` job");
  let c = at;
  while (c > 0 && /^ {2}#/.test(body[c - 1])) c--;
  return [...body.slice(0, c), ...PROVEN_JOB, "", ...body.slice(c)];
}

const MAIN = {
  lane: LANE,
  branches: "[main, 'bisect/**']",
  // The merge queue dispatches main's run once its set has landed (lib/set-tip.mjs, lib/queue-landing.mjs).
  on: [
    "  push:",
    "    branches: [main, 'bisect/**']",
    "  workflow_dispatch:",
    "    inputs:",
    "      set_tip:",
    "        description: \"true: the merge queue's set has landed; test main's tip against its newest commit whose test passed\"",
    "        required: false",
    "        default: \"\"",
  ],
  // MAIN'S TEST JOB ONLY TESTS (2026-10-20). ci-main runs on a second, test-only home too (the b550: a box with a
  // fenced DRAM fault never ships an image or a deploy), so the deploy that was a step of the test job is a job of its
  // own on light-main, after it. ci.yml keeps the step: on a pull request it never runs, and a job there would be
  // scheduled on a runner for every pull request just to skip.
  transform: (body) => [...withoutTrailingComment(trimEnd(withProvenJob(testWaitsOnProven(dropSteps(body, [DEPLOY_STEP]))))), "", ...DEPLOY_JOB],
  // THE SET'S TIP (lib/set-tip.mjs): how many pull requests the queue is about to land (a push to main stands
  // down while more are coming), and whether this run is the set's tip run the queue dispatched once they had.
  env: ["env:", "  QUEUE_LANDING: ${{ vars.COBBLR_QUEUE_LANDING }}", "  CI_SET_TIP: ${{ github.event.inputs.set_tip }}"],
  group: "ci-main-${{ github.ref }}-${{ github.sha }}",
  header: [
    "# The same CI as ci.yml, for pushes to main and bisect branches, on",
    "# runner labels only they use (light-main, ci-main), so the release's green",
    "# candidate never waits behind the pull-request queue.",
  ],
  tail: [
    "",
    "  # A job that stood down (stand-down-if-superseded.sh) ends success with its steps",
    "  # skipped; this posts its context again as a warning, \"skipped: superseded by X\",",
    "  # so no reader takes an untested commit for a tested one. scripts/ci/stood-down-report.mjs.",
    "  stood-down-report:",
    "    runs-on: light-main",
    "    needs: [typecheck, test]",
    "    if: always()",
    "    timeout-minutes: 5",
    "    steps:",
    "      - uses: https://github.com/actions/checkout@v4",
    "        with:",
    "          fetch-depth: 1",
    "      - name: A stood-down job says so on the commit",
    "        env:",
    "          GATE_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "        run: |",
    "          set -o pipefail",
    "          node scripts/ci/stood-down-report.mjs 2>&1 | tee /tmp/stood-down.out",
    "      - name: Ship this job's log to the CI log sink (Forgejo has no log API)",
    "        if: always()",
    "        run: |",
    "          [ -s /tmp/stood-down.out ] || echo \"(no output: the job failed before the report step)\" > /tmp/stood-down.out",
    "          curl -s --max-time 25 -X POST \\",
    "            -H \"x-ci-run: ${{ github.run_number }}\" \\",
    "            -H \"x-ci-sha: ${{ github.sha }}\" \\",
    "            -H \"x-ci-workflow: ${{ github.workflow }}\" \\",
    "            -H \"x-ci-job: stood-down-report\" \\",
    "            -H \"x-ci-status: ${{ job.status }}\" \\",
    "            -H \"x-ci-ref: ${{ github.ref_name }}\" \\",
    "            --data-binary @/tmp/stood-down.out \\",
    "            http://workshop:8767/ci-log \\",
    "            && echo \"shipped the report log to sink\" || echo \"(sink POST failed — non-fatal)\"",
  ],
};
export const FAST = {
  lane: FAST_LANE,
  branches: "['fast/**']",
  group: "ci-fast-${{ github.ref }}",
  // A newer push of fast/<pr> (the lane re-merged it onto a newer main) supersedes the older run: only
  // the newest merge of a pull request is worth the reserved runner's one slot (2026-10-15: four runs of
  // one pull request queued there, one after another).
  cancel: true,
  // A run goes on only while its pull request is open and still at the head it merged (fast-lane.mjs live).
  transform: (body) => liveGated(body),
  header: [
    "# The same CI as ci.yml, for a push to fast/<pr>: main plus one critical pull",
    "# request (scripts/ci/fast-lane.mjs), on labels only the reserved fast runner",
    "# carries (fast-light, fast-test), so a critical fix never waits behind the",
    "# queue it may be fixing. The last job writes its verdicts onto the PR's head.",
  ],
  tail: [
    "",
    "  # Each verdict above, written onto the pull request's head as its own check",
    "  # (CI / <job> (pull_request)), so merge-pr and the merge queue read the fast",
    "  # run like any other. scripts/ci/fast-lane.mjs report.",
    "  # On the fast lane's dispatcher, not fast-light: it only reads verdicts and writes checks, and on",
    "  # the fast runner's one slot it waited 28 min behind the NEXT critical run's tests (2026-10-13).",
    "  fast-lane-report:",
    "    runs-on: fast-dispatch",
    "    needs: [live, typecheck, test]",
    "    if: always() && needs.live.outputs.go == 'true'",
    "    timeout-minutes: 10",
    "    steps:",
    "      - uses: https://github.com/actions/checkout@v4",
    "        with:",
    "          fetch-depth: 2",
    "      - name: Write the verdicts onto the pull request",
    "        env:",
    "          GATE_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
    "        run: |",
    "          set -o pipefail",
    "          node scripts/ci/fast-lane.mjs report 2>&1 | tee /tmp/fast-report.out",
    "      - name: Ship this job's log to the CI log sink (Forgejo has no log API)",
    "        if: always()",
    "        run: |",
    "          [ -s /tmp/fast-report.out ] || echo \"(no report output: the job failed before the report step)\" > /tmp/fast-report.out",
    "          curl -s --max-time 25 -X POST \\",
    "            -H \"x-ci-run: ${{ github.run_number }}\" \\",
    "            -H \"x-ci-sha: ${{ github.sha }}\" \\",
    "            -H \"x-ci-workflow: ${{ github.workflow }}\" \\",
    "            -H \"x-ci-job: fast-lane-report\" \\",
    "            -H \"x-ci-status: ${{ job.status }}\" \\",
    "            -H \"x-ci-ref: ${{ github.ref_name }}\" \\",
    "            --data-binary @/tmp/fast-report.out \\",
    "            http://workshop:8767/ci-log \\",
    "            && echo \"shipped the report log to sink\" || echo \"(sink POST failed — non-fatal)\"",
  ],
};

export const IMPACT_SHARDS = 6;
/** The impact run's job for shard n of IMPACT_SHARDS. */
export const impactShardJob = (n) => `test-${n}`;
/** Steps of the test job that speak for a commit or deploy: a shard of the impact run is neither a verdict
 *  on main nor a release, so ci-impact.yml leaves them out. */
export const IMPACT_DROPS = [
  "No test file over its time budget",
  "Tests that passed only on a retry",
  "Keep this run's per-file times in the measurement ledger",
  "Test balance (no single file may become the job's wall clock)",
  "Did the affected set miss this? (tracker lane, on red)",
  "Say what this run covered (suite / affected, suite / full)",
  "The impact map's shadow",
  "Report the impact map's shadow",
  "Record the coverage cells the tests claim",
  "Find the merge that turned main red (main, on red)",
  "Report this merge's verdict to the red tip that asked (bisect runs)",
  "Deploy if the images are pushed (else the image side deploys)",
];

/** PURE. The `name` job's lines out of a workflow's jobs block (from its `  name:` line to the next job). */
export function jobLines(body, name) {
  const at = body.findIndex((l) => l === `  ${name}:`);
  if (at < 0) throw new Error(`ci.yml has no ${name} job`);
  let end = body.findIndex((l, i) => i > at && /^ {2}[a-z][a-z0-9-]*:\s*$/.test(l));
  if (end < 0) end = body.length;
  while (end > at && /^ {2}#/.test(body[end - 1])) end--;
  return body.slice(at, end);
}

/** PURE. `job` without the steps named in `names`: each from its `- name:` line to the next step or comment. */
export function dropSteps(job, names) {
  const out = [];
  const found = new Set();
  for (let i = 0; i < job.length; i++) {
    const m = /^ {6}- name: (.*)$/.exec(job[i]);
    if (m && names.includes(m[1].trim())) {
      found.add(m[1].trim());
      while (i + 1 < job.length && !/^ {6}(- |#)/.test(job[i + 1]) && !/^ {0,5}\S/.test(job[i + 1])) i++;
      continue;
    }
    out.push(job[i]);
  }
  const missing = names.filter((n) => !found.has(n));
  if (missing.length) throw new Error(`ci.yml's test job has no step named ${missing.map((n) => `"${n}"`).join(", ")} (IMPACT_DROPS in gen-ci-main.mjs)`);
  return out;
}

// THE TEST IMPACT MAP (#5761 A1, scripts/test-impact.mjs): ci.yml's test job, recording which source lines
// each api test runs. One file at a time against the job's one api, so no two files share its counts; six
// jobs, each a shard of the suite, so the night's run is a quarter hour a shard on the test runners, each a
// CI stack of its own. A first cut ran four apis in one job and broke 14 files (a job one api made, taken by
// another's worker); its fix, a database each, broke 59 (what the CI image bakes into the one database).
// A stack per job is the one that matches CI. The last job builds the map from every shard's part.
// ONE SHARD AT A TIME (#7751): the shards run as a chain, each needing the one before, not as a matrix. A matrix
// queued all six on `ci-test` at 06:23, and z87's one slot carries that label and every reserved lane, so on
// 2026-10-22 a critical fix waited behind them: Forgejo hands a runner the waiting job with the oldest `updated`
// (v15 models/actions/task.go), and a job blocked by `needs:` gets a fresh one when it unblocks, so a chain joins
// the line one shard at a time, behind whatever waited first. About 90 minutes a night instead of 45.
// THE NIGHTLY'S OWN LABEL (#6226, 2026-10-25): at 07:15Z shard test-4 took z87's one slot on `ci-test` while a critical
// fix's fast-lane jobs waited. `nightly` is served by no runner with a fast lane (lint:ci-runner-labels).
export const IMPACT = {
  lane: { "pr-check": "nightly", "ci-test": "nightly" },
  on: ["  workflow_dispatch:", "  schedule:", "    # Daily, after the A6 night lane (03Z-12Z, a6-admission NIGHT_ROOM_HOURS): at 06:23Z test-1 never", "    # fit there and paged every morning (#6226, 2026-11-10). Clear of the 13:13Z tracker.", "    # SINGLE SLOT OK: a lost night leaves yesterday's map, and selection judges a change against", "    # the map's own commit, so an older map is still a correct one.", "    - cron: '30 12 * * *'"],
  group: "ci-impact-${{ github.run_id }}",
  header: [
    "# ci.yml's test job, recording which source lines each api test runs (the test",
    "# impact map, scripts/test-impact.mjs): one file at a time, a shard per job, and",
    "# the last job builds the map from the parts.",
  ],
  transform(body) {
    let job = jobLines(body, "test");
    job = dropSteps(job, IMPACT_DROPS);
    const set = (lines, from, to) => {
      const i = lines.findIndex((l) => l === from);
      if (i < 0) throw new Error(`ci.yml's test job has no line "${from.trim()}"`);
      lines[i] = to;
    };
    set(job, '      ATTRIBUTION: ""', '      ATTRIBUTION: "1"');
    const shards = [];
    for (let n = 1; n <= IMPACT_SHARDS; n++) {
      const one = [...job];
      set(one, "  test:", `  ${impactShardJob(n)}:`);
      set(one, '      IMPACT_SHARD: ""', `      IMPACT_SHARD: ${n}/${IMPACT_SHARDS}`);
      // Every shard runs: a red one still leaves its part for the map, which says what it is missing.
      if (n > 1) one.splice(1, 0, `    needs: ${impactShardJob(n - 1)}`, "    if: ${{ !cancelled() }}");
      shards.push(...trimEnd(one), "");
    }
    return ["jobs:", ...trimEnd(shards)];
  },
  tail: [
    "",
    "  # Every shard's part, as one map, to the sink (POST /impact). Only when all are in: a map missing a",
    "  # shard would never select that shard's tests. scripts/test-impact.mjs assemble.",
    "  impact-map:",
    "    runs-on: nightly",
    `    needs: [${Array.from({ length: IMPACT_SHARDS }, (_, i) => impactShardJob(i + 1)).join(", ")}]`,
    "    if: always()",
    "    timeout-minutes: 10",
    "    steps:",
    "      - uses: https://github.com/actions/checkout@v4",
    "        with:",
    "          fetch-depth: 1",
    "      - name: Install deps (the map parses TypeScript)",
    "        run: |",
    "          STORE_FLAG=\"\"; [ -d /pnpm-store ] && STORE_FLAG=\"--store-dir /pnpm-store\"",
    "          corepack enable",
    "          pnpm install --frozen-lockfile $STORE_FLAG",
    "      - name: Build the map from the shards' parts",
    "        run: |",
    "          set -o pipefail",
    `          node scripts/test-impact.mjs assemble --run "$GITHUB_RUN_ID" --shards ${IMPACT_SHARDS} --commit "$GITHUB_SHA" 2>&1 | tee /tmp/impact-map.out`,
    "      - name: Ship this job's log to the CI log sink (Forgejo has no log API)",
    "        if: always()",
    "        run: |",
    "          [ -s /tmp/impact-map.out ] || echo \"(no output: the job failed before the map step)\" > /tmp/impact-map.out",
    "          curl -s --max-time 25 -X POST \\",
    "            -H \"x-ci-run: ${{ github.run_number }}\" \\",
    "            -H \"x-ci-sha: ${{ github.sha }}\" \\",
    "            -H \"x-ci-workflow: ${{ github.workflow }}\" \\",
    "            -H \"x-ci-job: impact-map\" \\",
    "            -H \"x-ci-status: ${{ job.status }}\" \\",
    "            -H \"x-ci-ref: ${{ github.ref_name }}\" \\",
    "            --data-binary @/tmp/impact-map.out \\",
    "            http://workshop:8767/ci-log \\",
    "            && echo \"shipped the map log to sink\" || echo \"(sink POST failed — non-fatal)\"",
  ],
};

// THE DIRECT POLICY'S RECHECK (lib/direct-merge.mjs): a pull request whose files main changed since its
// green run gets one run on main plus its head, pushed to recheck/<pr>-<head>. It ran on main's lane until
// 2026-10-11, when three rechecks held both of main's runners and main's own typechecks waited half an
// hour behind them: a recheck is a pull request's run, so it takes the pull request lane's labels.
export const RECHECK = {
  lane: { "pr-check": "pr-check", "ci-test": "ci-test" },
  // A rules re-check (recheck/<pr>-<head>-rules) is ci-recheck-rules.yml's: typecheck only (RECHECK_RULES).
  branches: "['recheck/**', '!recheck/**-rules']",
  group: "ci-recheck-${{ github.ref }}-${{ github.sha }}",
  header: [
    "# The same CI as ci.yml, for a push to recheck/<pr>-<head>: the direct policy's",
    "# one run of a pull request on current main (scripts/lib/direct-merge.mjs). On",
    "# the pull request lane's own labels: a recheck is a pull request's run, and on",
    "# main's lane it held main's own typechecks behind it.",
  ],
  tail: [],
};

// THE RE-CHECK THAT FREEZES MAIN RUNS FIRST (lib/main-freeze.mjs, 2026-10-17). While main is frozen for one pull
// request's re-check, every other merge waits for it; on the pull request lane it queued behind the very pull
// requests the freeze held, so #6952's fourth re-check waited an hour while about forty green ones waited on it.
// That one run, pushed to recheck-first/<pr>-<head>, takes the reserved fast runner's labels.
// Its own labels, on its own reserved runner (cobblr-recheck-aurora, server-setup #312): on the fast runner's one
// slot #7008's freeze re-check waited behind a critical pull request's run while every merge waited (2026-10-17).
export const RECHECK_FIRST_LANE = { "pr-check": "fast-recheck-light", "ci-test": "fast-recheck-test" };
export const RECHECK_FIRST = {
  lane: RECHECK_FIRST_LANE,
  branches: "['recheck-first/**', '!recheck-first/**-rules']",
  group: "ci-recheck-first-${{ github.ref }}-${{ github.sha }}",
  header: [
    "# The same CI as ci.yml, for a push to recheck-first/<pr>-<head>: the re-check",
    "# that holds main frozen (scripts/lib/main-freeze.mjs). On labels only it asks",
    "# for (its own reserved runner), so it never waits behind anything else.",
  ],
  tail: [],
};

// A RULES RE-CHECK RUNS ITS TYPECHECK AND NOTHING ELSE (lib/direct-merge.mjs, #6608). Main gained a lint or a
// tree-reading test since a pull request's green run and none of its files changed on main, so the typecheck job,
// where those rules run, is the whole judgement (direct-merge's ciWord reads only `typecheck` for one). Pushed to
// recheck/<pr>-<head>-rules, it ran all of ci-recheck.yml: its test job queued for one of the few test slots, set
// up, and skipped its suite (ci-affected.sh), a verdict nobody read (2026-10-19: three at once, #7007, #7457 and
// #7459). A workflow of its own has no test job, so none is ever queued; the lanes above ignore -rules branches.
/** PURE. ci.yml's typecheck (its parts and their gate) alone, as a workflow's jobs block. */
const typecheckOnly = (body) => ["jobs:", ...trimEnd(TYPECHECK_JOBS.flatMap((name) => [...trimEnd(jobLines(body, name)), ""]))];
export const RECHECK_RULES = {
  lane: RECHECK.lane,
  branches: "['recheck/**-rules']",
  group: "ci-recheck-rules-${{ github.ref }}-${{ github.sha }}",
  transform: typecheckOnly,
  header: [
    "# ci.yml's typecheck job alone, for a push to recheck/<pr>-<head>-rules: a re-check",
    "# because main gained a rule (a lint, a tree-reading test), judged by the typecheck",
    "# job where those rules run (scripts/lib/direct-merge.mjs). No test job is queued.",
  ],
  tail: [],
};
export const RECHECK_FIRST_RULES = {
  lane: RECHECK_FIRST_LANE,
  branches: "['recheck-first/**-rules']",
  group: "ci-recheck-first-rules-${{ github.ref }}-${{ github.sha }}",
  transform: typecheckOnly,
  header: [
    "# ci.yml's typecheck job alone, for a push to recheck-first/<pr>-<head>-rules: the",
    "# rules re-check that holds main frozen, on its reserved runner's labels",
    "# (scripts/lib/main-freeze.mjs). No test job is queued.",
  ],
  tail: [],
};

/**
 * The fast lane's jobs wait on a `live` job, on the dispatcher's small slot, that asks whether the pull
 * request is still open and still at the head this run merged (scripts/ci/fast-lane.mjs live). A run
 * queued before its pull request closed or moved on then stands down in seconds instead of holding the
 * reserved runner (2026-10-15: #6587, closed, held it for over an hour while the owner asked why the
 * fast lane was not running).
 */
function liveGated(body) {
  const out = [];
  let inJob = null;
  let seenCheckout = null;
  for (const line of trimEnd(body)) {
    const job = /^  ([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (job) inJob = job[1];
    if (line === "jobs:") {
      out.push(line, ...LIVE_JOB);
      continue;
    }
    // Every job of ci.yml waits on the live job and runs only when it says go. ci.yml's own `if:`
    // (a pull request's ci:ready gate) never applies to a push to fast/<pr>, so it is replaced.
    if (inJob && /^    runs-on: /.test(line)) {
      // The typecheck gate has a `needs:` and an `if:` of its own below: the live job joins them there.
      if (inJob === "typecheck") {
        out.push(line);
        continue;
      }
      out.push(line, "    needs: [live]", "    if: needs.live.outputs.go == 'true'");
      continue;
    }
    if (inJob && inJob !== "typecheck" && /^    needs: /.test(line)) throw new Error(`ci.yml's ${inJob} needs a job the fast lane does not merge with live`);
    if (inJob === "typecheck" && line.startsWith("    needs: [")) {
      out.push(line.replace("needs: [", "needs: [live, "));
      continue;
    }
    if (inJob === "typecheck" && line === "    if: always()") {
      out.push("    if: always() && needs.live.outputs.go == 'true'");
      continue;
    }
    // After the job's checkout, a background watch that stops the job if its pull request merges or closes while it
    // runs (fast-lane.mjs watch): `live` above asks only before it starts.
    if (inJob && /^ {6}(- name: |#)/.test(line) && seenCheckout === inJob) {
      out.push(...WATCH_STEP);
      seenCheckout = null;
    }
    if (inJob && line === "      - name: Checkout") seenCheckout = inJob;
    out.push(line);
  }
  return out;
}
const WATCH_STEP = [
  "      - name: Stand down if the pull request merges or closes mid-run (fast-lane.mjs watch)",
  "        env:",
  "          GATE_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
  "          TESTED_HEAD: ${{ needs.live.outputs.head }}",
  "        run: setsid nohup node scripts/ci/fast-lane.mjs watch > /tmp/fast-lane-watch.log 2>&1 < /dev/null &",
];
const LIVE_JOB = [
  "  # Is this run still worth the reserved runner? Only while its pull request is open and at this head.",
  "  live:",
  "    runs-on: fast-dispatch",
  "    timeout-minutes: 5",
  "    outputs:",
  "      go: ${{ steps.live.outputs.go }}",
  "      head: ${{ steps.live.outputs.head }}",
  "    steps:",
  "      - uses: https://github.com/actions/checkout@v4",
  "        with:",
  "          fetch-depth: 2",
  "      - id: live",
  "        env:",
  "          GATE_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
  "        run: node scripts/ci/fast-lane.mjs live",
  "",
];
/** PURE. ci.yml's jobs for a lane that a push starts: without each job's pull request gate (its comment and its
 *  `if: >-` block, which opens `github.event_name != 'pull_request' ||`), which only a pull request's events
 *  ever read. Throws when a job still reads the admission mode after. */
export function withoutAdmission(body) {
  const kept = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "    if: >-" && /github\.event_name != 'pull_request' \|\|/.test(body[i + 1] ?? "")) {
      while (kept.length && /^ {4}#/.test(kept[kept.length - 1])) kept.pop();
      while (i + 1 < body.length && /^ {6}/.test(body[i + 1])) i++;
      continue;
    }
    kept.push(body[i]);
  }
  if (kept.some((l) => /CI_ADMISSION_MODE|ci:admitted/.test(l) && !/^\s*#/.test(l))) throw new Error("a ci.yml job still reads its pull request gate after withoutAdmission");
  return kept;
}

/** PURE. ci.yml's jobs without `suite-wanted` and test's need of it (2026-11-19, #6226): that job only lets a pull
 *  request's test skip with no runner in set mode, and a lane a push or a recheck starts never skips its suite. Throws
 *  when ci.yml has no such job, or test no longer needs it in the one line this removes. */
export function withoutSuiteWanted(body) {
  const at = body.findIndex((l) => l === "  suite-wanted:");
  if (at < 0) throw new Error("ci.yml has no suite-wanted job");
  let end = body.findIndex((l, i) => i > at && /^ {2}[a-z][a-z0-9-]*:\s*$/.test(l));
  if (end < 0) end = body.length;
  const kept = [...body.slice(0, at), ...body.slice(end)];
  const need = kept.findIndex((l) => l === "    needs: suite-wanted");
  if (need < 0) throw new Error("ci.yml's test job no longer needs suite-wanted in one `needs: suite-wanted` line");
  // The need's own comment line goes with it.
  const from = /^ {4}# It runs only when suite-wanted did/.test(kept[need - 1] ?? "") ? need - 1 : need;
  kept.splice(from, need - from + 1);
  if (kept.some((l) => /suite-wanted/.test(l))) throw new Error("a ci.yml job still names suite-wanted after withoutSuiteWanted");
  return kept;
}

/** ci.yml's typecheck parts and their gate, which every lane carries (the router before them, it does not). */
/** The labels whose write starts the typecheck, as each part and the gate say it in ci.yml. The lanes drop it. */
const TYPECHECK_LABELS = "(github.event.action != 'labeled' && github.event.action != 'label_updated') || github.event.label.name == 'ci:ready' || github.event.label.name == 'ci:admitted'";

export const TYPECHECK_JOBS = ["lints", "tsgo", "units-1", "units-2", "typecheck"];

/** PURE. ci.yml's jobs without `typecheck-wanted`, the parts' need of it and the gate's reading of it: it answers
 *  only a pull request's events, and a lane a push or a recheck starts always runs every part. Throws when ci.yml no
 *  longer has that shape. */
export function withoutTypecheckWanted(body) {
  const at = body.findIndex((l) => l === "  typecheck-wanted:");
  if (at < 0) throw new Error("ci.yml has no typecheck-wanted job");
  let end = body.findIndex((l, i) => i > at && /^ {2}[a-z][a-z0-9-]*:\s*$/.test(l));
  if (end < 0) end = body.length;
  while (end > at && /^ {2}#/.test(body[end - 1])) end--;
  let from = at;
  while (from > 0 && /^ {2}#/.test(body[from - 1])) from--;
  const kept = [];
  for (const l of [...body.slice(0, from), ...body.slice(end)]) {
    if (l === "    needs: typecheck-wanted" || l === `    if: ${TYPECHECK_LABELS}`) continue;
    kept.push(l.replace("needs: [typecheck-wanted, ", "needs: [").replace(`if: always() && needs.typecheck-wanted.result != 'skipped' && (${TYPECHECK_LABELS})`, "if: always()"));
  }
  if (kept.some((l) => /typecheck-wanted/.test(l) && !/^\s*#/.test(l))) throw new Error("a ci.yml job still names typecheck-wanted after withoutTypecheckWanted");
  return kept;
}

/** ci-main.yml's (or, with FAST, ci-fast.yml's) text, from ci.yml's. Throws when ci.yml no longer has the shape this relies on. */
export function generate(ci, kind = MAIN) {
  const LANE = kind.lane;
  const lines = ci.split("\n");
  const at = (re, from = 0) => {
    const i = lines.findIndex((l, n) => n >= from && re.test(l));
    if (i < 0) throw new Error(`ci.yml has no line matching ${re}`);
    return i;
  };
  const on = at(/^on:\s*$/);
  const conc = at(/^concurrency:\s*$/, on);
  const jobs = at(/^jobs:\s*$/, conc);
  const pr = at(/^ {2}pull_request:\s*$/, on);
  if (pr > conc) throw new Error("ci.yml's pull_request trigger is not inside its on: block");
  if (lines.slice(on, conc).some((l) => /^ {2}push:/.test(l))) throw new Error("ci.yml must not trigger on push: main's pushes run ci-main.yml");
  // ci.yml's pull_request path filter, when it has one (it has none since
  // the docs-only workflow went: the selectors skip what a change cannot reach).
  const paths = [];
  const pi = lines.findIndex((l, n) => n > pr && n < conc && /^ {4}paths-ignore:\s*$/.test(l));
  if (pi >= 0) for (let i = pi + 1; i < conc && /^ {6}- /.test(lines[i]); i++) paths.push(lines[i]);

  const body = withoutAdmission(withoutTypecheckWanted(withoutSuiteWanted(lines.slice(jobs)))).map((l) => {
    const m = /^( {4}runs-on: )(\S+)\s*$/.exec(l);
    if (!m) return l;
    const to = LANE[m[2]];
    if (!to) throw new Error(`ci.yml has a job on '${m[2]}', which has no ${kind === MAIN ? "main" : kind === FAST ? "fast" : kind === IMPACT ? "impact" : kind === RECHECK_FIRST || kind === RECHECK_FIRST_RULES ? "recheck-first" : "recheck"} lane in gen-ci-main.mjs`);
    return `${m[1]}${to}`;
  });
  for (const [from, to] of Object.entries(LANE)) {
    if (!body.some((l) => l === `    runs-on: ${to}`)) throw new Error(`no ci.yml job ran on '${from}'`);
  }
  const name = lines.find((l) => /^name:/.test(l));
  return [
    "# GENERATED from ci.yml by scripts/gen-ci-main.mjs. Do not edit: change",
    "# ci.yml and run `node scripts/gen-ci-main.mjs` (lint:ci-main-generated).",
    "#",
    ...kind.header,
    "# Why, and what differs: the header of",
    "# scripts/gen-ci-main.mjs.",
    "",
    name,
    "",
    "on:",
    ...(kind.on ?? ["  push:", `    branches: ${kind.branches}`, ...(paths.length ? ["    paths-ignore:", ...paths] : [])]),
    "",
    "concurrency:",
    `  group: ${kind.group}`,
    `  cancel-in-progress: ${kind.cancel ? "true" : "false"}`,
    "",
    ...(kind.env ? [...kind.env, ""] : []),
    ...(kind.transform ? kind.transform(body) : kind.tail.length ? trimEnd(body) : body),
    ...kind.tail,
    ...(kind.tail.length ? [""] : []),
  ].join("\n");
}

/** The comment block a dropped last step leaves at the job's end (ci.yml's "A STEP, not a job" note). */
function withoutTrailingComment(lines) {
  let e = lines.length;
  while (e > 0 && /^ {6}#/.test(lines[e - 1])) e--;
  return trimEnd(lines.slice(0, e));
}

function trimEnd(lines) {
  let e = lines.length;
  while (e > 0 && lines[e - 1].trim() === "") e--;
  return lines.slice(0, e);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ci = readFileSync(SRC, "utf8");
  const outs = [[OUT, generate(ci, MAIN)], [OUT_FAST, generate(ci, FAST)], [OUT_RECHECK, generate(ci, RECHECK)], [OUT_RECHECK_FIRST, generate(ci, RECHECK_FIRST)], [OUT_RECHECK_RULES, generate(ci, RECHECK_RULES)], [OUT_RECHECK_FIRST_RULES, generate(ci, RECHECK_FIRST_RULES)], [OUT_IMPACT, generate(ci, IMPACT)]];
  if (process.argv.includes("--check")) {
    let bad = 0;
    for (const [out, want] of outs) {
      let have = "";
      try {
        have = readFileSync(out, "utf8");
      } catch {}
      if (have !== want) {
        console.error(`lint:ci-main-generated - ${out.slice(ROOT.length + 1)} is not what ci.yml generates. Run: node scripts/gen-ci-main.mjs`);
        bad = 1;
      }
    }
    if (bad) process.exit(1);
    console.log("lint:ci-main-generated OK (ci-main.yml, ci-fast.yml, ci-recheck.yml, ci-recheck-first.yml, their -rules typecheck-only twins and ci-impact.yml are ci.yml on their lanes)");
  } else {
    for (const [out, want] of outs) {
      writeFileSync(out, want);
      console.log(`wrote ${out.slice(ROOT.length + 1)}`);
    }
  }
}
