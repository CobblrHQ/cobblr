// How many of an order's line are really done? The shop floor knows, and the
// module that bills the order must not read the floor's tables. Whoever keeps
// such a count registers here once, at load; the biller asks for the lines it
// is about to bill. A line nobody counts has no answer, and a workspace with
// none of these modules is never asked.

import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract/platform-runtime";

export interface CountedLine { id: string; part_id: string | null; qty: number }
/** What was set to be made for the line, and how many of those came out good. */
export interface LineCount { planned: number; made: number }
export interface LineCounter {
  /** The module that keeps the count; a workspace without it is not asked. */
  module: string;
  /** Only the lines it has work for. It throws when it cannot read them: silence would pass for "nothing to say". */
  read(orgId: string, order: { kind: string; id: string }, lines: readonly CountedLine[]): Promise<ReadonlyMap<string, LineCount>>;
}

const counters = new Map<string, LineCounter>();
export function registerLineCounter(counter: LineCounter): void {
  counters.set(counter.module, counter);
}

const tidy = (n: number) => Math.round(n * 1e6) / 1e6;

/** Good pieces of each line that has work planned for it. What was never planned to be made is there already. */
export async function goodOfLines(orgId: string, order: { kind: string; id: string }, lines: readonly CountedLine[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!counters.size || !lines.length) return out;
  const meta = platform().db.meta as unknown as Kysely<{ org_modules: { org_id: string; module_name: string } }>;
  const on = await meta.selectFrom("org_modules").select("module_name").where("org_id", "=", orgId).where("module_name", "in", [...counters.keys()]).execute();
  const sums = new Map<string, LineCount>();
  for (const { module_name } of on) {
    for (const [id, c] of await counters.get(module_name)!.read(orgId, order, lines)) {
      const had = sums.get(id) ?? { planned: 0, made: 0 };
      sums.set(id, { planned: had.planned + c.planned, made: had.made + c.made });
    }
  }
  for (const l of lines) {
    const c = sums.get(l.id);
    if (c) out.set(l.id, tidy(Math.min(l.qty, Math.max(c.made, l.qty - Math.max(0, c.planned - c.made), 0))));
  }
  return out;
}
