// Whether an automation is for a record: the one rule the engine runs by
// (wires.ts) and every surface that says beforehand what will run asks
// (effectsOf, wires-set-off.ts), so the two cannot answer differently.

import { lookup, recordIsGone, resolveKind } from "./entities.js";

/** One on a module's own kind is for every record of that kind, whichever
 *  collection it is in; one on a collection is for that collection's records
 *  only (#10280). A record found in neither, or one that could not be read, is
 *  not another collection's: the automation goes on, and its action says what
 *  is wrong. */
export async function wireIsForRecord(orgId: string, sourceKind: string, recordId: string): Promise<boolean> {
  const { base, instance } = await resolveKind(orgId, sourceKind);
  if (!instance) return true;
  if (await lookup(orgId, sourceKind, recordId)) return true;
  // lookup answers "none" for a failed read too, and an automation must not be lost to one.
  return !((await recordIsGone(orgId, sourceKind, recordId)) && (await lookup(orgId, base, recordId)));
}
