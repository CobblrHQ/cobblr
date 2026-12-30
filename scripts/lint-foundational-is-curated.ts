#!/usr/bin/env tsx
// A first-party module that declares band foundational is on the kernel's curated foundational list, or it is silently a stock module no workspace is born with.
//
// THE BUG THIS PREVENTS. core-services (the Services job tables) and
// core-presentation both declared `band: "foundational"` and were never added
// to modules.required in the home product definition. The kernel treats an
// uncurated foundational flag as a stray, prints one warning at boot, and
// handles the module as a disableable stock module that signup does not
// enable and the boot reconcile does not heal. So no workspace had
// core_services_jobs: every service call answered `relation
// "core_services_jobs" does not exist`, while the api suite stayed green,
// because its fresh-workspace helper enables every loaded module by hand.
//
// THE RULE. Every `modules/<name>/src/module.ts` whose manifest says
// `band: "foundational"` is named in modules.required. A module that
// should be optional says `band: "stock"` instead; a flag the kernel will
// ignore is never the way to say it.
//
// THE BOUNDARY. First-party modules only. The allowlist exists so a module
// from elsewhere (a sandboxed install) cannot make itself permanent by
// declaring the band; the warning is right for those and this lint does not
// read them.
//
//   npx tsx scripts/lint-foundational-is-curated.ts   (pnpm lint foundational-is-curated)
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homeProduct } from "../packages/platform-contract/src/home-product.js";

const DEFINITION = "packages/platform-contract/src/home-product.json";

interface Violation {
  file: string;
  line: number;
  what: string;
}

function check(curated: Set<string>): Violation[] {
  const out: Violation[] = [];
  for (const dir of readdirSync("modules")) {
    const file = join("modules", dir, "src", "module.ts");
    if (!existsSync(file)) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    const bandAt = lines.findIndex((l) => /^\s*band:\s*"foundational"/.test(l));
    if (bandAt < 0) continue;
    const name = /^\s*name:\s*"([^"]+)"/m.exec(lines.join("\n"))?.[1] ?? dir;
    if (!curated.has(name))
      out.push({
        file,
        line: bandAt + 1,
        what: `${name} declares band "foundational" but is not in modules.required (${DEFINITION}): no workspace is born with it`,
      });
  }
  return out;
}

const violations = check(new Set(homeProduct.modules.required));
if (violations.length) {
  console.error(`lint:foundational-is-curated - ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  ${v.file}:${v.line}  ${v.what}`);
  console.error(`Add it to modules.required in ${DEFINITION}, or declare band "stock" if it is meant to be optional.`);
  process.exit(1);
}
console.log(`lint:foundational-is-curated OK`);
