#!/usr/bin/env tsx
// A tool offered at one assistant door is offered at all of them (Cobb's chat, the hosted MCP endpoint, the stdio server), or is listed with why not.
//
// THE BUG THIS PREVENTS. 2026-12-24 (#10145): code mode was served at the two
// MCP doors and not in Cobb's chat, and the stdio server had sixteen tools of
// its own that no list explained. A model with fewer tools answers anyway, so
// nothing failed: a person could ask one assistant for something the other
// could not do.
//
// THE RULE. The three lists are read from the source each door builds its own
// from (lib/door-tools.ts). A tool missing at a door fails unless
// ONE_DOOR_TOOLS names it, the doors it is at, and why; an entry whose doors
// no longer match fails too, so a reason cannot excuse the next gap.
//
// THE BOUNDARY. What a door withholds from ONE caller is not a difference
// between doors: a read-only token, a switched-off module, a chat model that
// is not given scripts (script-models.ts) all get a shorter list of the same
// tools. Those are tested where they are decided.
//
//   npx tsx scripts/lint-door-parity.ts   (pnpm lint door-parity)
import { doorDifferences, DOORS, toolsAt } from "./lib/door-tools.ts";

const found = doorDifferences();
if (found.length) {
  console.error(`lint:door-parity - ${found.length} difference(s) between the assistant doors:`);
  for (const f of found) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`lint:door-parity OK (${DOORS.map((d) => `${d} ${toolsAt(d).size}`).join(", ")})`);
