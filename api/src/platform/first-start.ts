// What a new workspace starts with, said at sign-up: home or shop.
//
// Cobblr runs a home and runs a shop; both are first-class starts. The
// workspace is made the same for everyone (the foundations and the ambient
// modules), then the answer turns on the few domain modules that start needs.
// Each module says which starts it belongs to (`firstStarts` in its manifest),
// so the platform names none of them.
//
// Existing workspaces never change: this runs once, at sign-up, for a start
// the person chose.
import type { FirstStart, ModuleManifest } from "@cobblr/platform-contract";

/** The modules a start turns on, in the order given (the registry's, where a
 *  module comes after what it needs). */
export function modulesForStart(modules: readonly Pick<ModuleManifest, "name" | "firstStarts">[], start: FirstStart): string[] {
  return modules.filter((m) => m.firstStarts?.includes(start)).map((m) => m.name);
}

/** Turn on what the start needs. Best effort per module, like the defaults:
 *  a start that cannot turn one module on still gives the rest. Returns what
 *  is on. */
export async function applyFirstStart(orgId: string, userId: string, start: FirstStart): Promise<string[]> {
  // Loaded here, not at the top, so the rule above can be read without a database.
  const { enableModuleForOrg } = await import("../modules/enable.js");
  const { USER_SOURCE } = await import("./bundle-claims.js");
  const { list } = await import("../modules/registry.js");
  const on: string[] = [];
  for (const name of modulesForStart(list(), start)) {
    try {
      await enableModuleForOrg(orgId, name, { userId, claimedBy: USER_SOURCE });
      on.push(name);
    } catch (err) {
      console.error(`[first-start] ${start}: could not turn on ${name} for ${orgId}:`, (err as Error).message);
    }
  }
  return on;
}
