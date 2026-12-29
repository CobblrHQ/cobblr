// Re-seal everything sealed with TENANT_CREDS_ENCRYPTION_KEY, with the api
// running, and say what still needs an older key.
//
//   node dist/tools/rotate-tenant-creds-key.js --status     what is sealed under which key
//   node dist/tools/rotate-tenant-creds-key.js --dry-run    check every value opens, write nothing
//   node dist/tools/rotate-tenant-creds-key.js              re-seal under the current key
//
// Env: DATABASE_URL, TENANT_CREDS_ENCRYPTION_KEY (the new key),
// TENANT_CREDS_PREVIOUS_KEYS (the old ones). The older offline form still
// works: NEW_TENANT_CREDS_ENCRYPTION_KEY names the target and
// TENANT_CREDS_ENCRYPTION_KEY is then an old key.
// Procedure: docs/operations/PRODUCTION_DEPLOY.md, "Key rotation".
//
// Exit status: 0 done, 1 values still need an old key or nothing opens them,
// 2 the environment is not usable.

import { pathToFileURL } from "node:url";
import { enableFipsMode } from "@cobblr/platform-contract/approved-crypto";
import { createPool } from "../db/client-error-guard.js";
import { emptyReport, needingAttention, resealDatabase, type ResealReport } from "../db/reseal.js";
import { createKeyRing, parsePreviousKeys, type KeyRing } from "../db/sealing.js";

export function ringFromEnv(env: NodeJS.ProcessEnv): KeyRing {
  const current = env.TENANT_CREDS_ENCRYPTION_KEY || "";
  const target = env.NEW_TENANT_CREDS_ENCRYPTION_KEY || "";
  if (!current) throw new Error("TENANT_CREDS_ENCRYPTION_KEY is required.");
  const previous = parsePreviousKeys(env.TENANT_CREDS_PREVIOUS_KEYS);
  if (target && target === current) throw new Error("Old and new keys are identical: nothing to rotate.");
  return createKeyRing({ current: target || current, previous: target ? [current, ...previous] : previous, named: true });
}

function print(report: ResealReport): void {
  if (!report.found.size) console.log("Nothing sealed was found.");
  for (const [where, states] of [...report.found].sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`  ${where}: ${[...states].map(([state, n]) => `${n} ${state}`).join(", ")}`);
  }
}

async function eachDatabase(url: string, ring: KeyRing, apply: boolean): Promise<ResealReport> {
  const report = emptyReport();
  const platform = createPool({ connectionString: url }, "reseal");
  let names: string[];
  try {
    const orgs = await platform.query<{ db_name: string | null }>("select db_name from orgs order by created_at");
    names = [...new Set(orgs.rows.flatMap((r) => (r.db_name ? [r.db_name] : [])))];
    await resealDatabase(platform, ring, apply, report);
  } finally {
    await platform.end();
  }
  for (const name of names) {
    const target = new URL(url);
    target.pathname = "/" + name;
    const db = createPool({ connectionString: target.toString() }, "reseal");
    try {
      await resealDatabase(db, ring, apply, report);
    } finally {
      await db.end();
    }
  }
  return report;
}

async function main(): Promise<number> {
  const status = process.argv.includes("--status");
  const dryRun = process.argv.includes("--dry-run");
  const url = process.env.DATABASE_URL;
  let ring: KeyRing;
  try {
    if (process.env.COBBLR_FIPS_MODE === "true") enableFipsMode();
    if (!url) throw new Error("DATABASE_URL is required.");
    ring = ringFromEnv(process.env);
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }

  // Every database is read before any is written: a value nothing opens means a
  // key is missing, and that is worth knowing before half the rows have moved.
  const before = await eachDatabase(url, ring, false);
  print(before);
  const unreadable = [...before.found.values()].reduce((n, s) => n + (s.get("unreadable") ?? 0), 0);
  if (status || dryRun) {
    const left = needingAttention(before);
    console.log(left ? `${left} value(s) still need an older key or cannot be opened. Keep the previous keys.` : "Nothing needs a previous key.");
    return left ? 1 : 0;
  }
  if (unreadable && !process.argv.includes("--skip-unreadable")) {
    console.error(`Nothing was written: ${unreadable} value(s) open with no held key. Add the missing key to TENANT_CREDS_PREVIOUS_KEYS, or pass --skip-unreadable to leave them as they are.`);
    return 1;
  }
  let rewritten = 0;
  for (let pass = 0; pass < 5; pass++) {
    const done = await eachDatabase(url, ring, true);
    rewritten += done.rewritten;
    if (!done.moved && !done.rewritten) break;
  }
  console.log(`Re-sealed ${rewritten} value(s).`);
  const left = needingAttention(await eachDatabase(url, ring, false));
  console.log(
    left
      ? `${left} value(s) still need an older key or cannot be opened. Keep the previous keys and run this again.`
      : "Everything is sealed under the current key. Keep the old key as long as backups made with it are kept.",
  );
  if (process.env.NEW_TENANT_CREDS_ENCRYPTION_KEY) {
    console.log("Now set TENANT_CREDS_ENCRYPTION_KEY to the new key (and the old one in TENANT_CREDS_PREVIOUS_KEYS), then restart the api.");
  }
  return left ? 1 : 0;
}

export function run(): Promise<void> {
  return main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) void run();
