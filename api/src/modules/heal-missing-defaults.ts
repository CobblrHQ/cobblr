import { defaultsStillToEnable } from "./default-modules-turned-off.js";
import { withinBudget } from "./within-budget.js";

/** Workspaces given a new default module at once. The server answers nobody
 *  until this is done, and one at a time a server with 600 took five minutes;
 *  each holds a connection or two, and Postgres starts with 100. */
export const WORKSPACES_AT_ONCE = 6;

const NONE: ReadonlySet<string> = new Set();

/** Run `heal` for every workspace that lacks one of the wanted modules, and for
 *  no other: opening a complete workspace on every start is what this saves. A
 *  module its people turned off is not lacking. Returns the workspaces the
 *  budget left unhealed. */
export async function healMissingDefaults(
  orgIds: readonly string[],
  have: ReadonlyMap<string, ReadonlySet<string>>,
  turnedOff: ReadonlyMap<string, ReadonlySet<string>>,
  wanted: readonly string[],
  budgetMs: number,
  heal: (orgId: string) => Promise<void>,
  now: () => number = Date.now,
): Promise<string[]> {
  const missing = orgIds.filter((id) => defaultsStillToEnable(wanted, have.get(id) ?? NONE, turnedOff.get(id) ?? NONE).length > 0);
  const { left } = await withinBudget(missing, budgetMs, heal, now, WORKSPACES_AT_ONCE);
  return left;
}
