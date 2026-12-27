// A new spool and its type are two writes: the spool is saved, then filed under
// its type, found or made (inventory:lift-to-type). Two things can fall between.
//
//   - The family repair (api/families.ts) reads the spool before it is filed, sees
//     one with no type, and makes a type named for that spool. A spool being
//     added says so here, and the repair leaves the collection to its next look.
//   - Two spools of one new line, added at once, each find no type and each make
//     one. Looking for a type and making it is one turn, taken by the lift and
//     the repair alike.
import { platform } from "@cobblr/platform-contract";

const underway = new Map<string, number>();
const at = (orgId: string, collection: string) => `${orgId}:${collection}`;

/** Runs the save-and-file of one new thing, marked for the repair while it lasts. */
export async function whileFiling<T>(orgId: string, collection: string, work: () => Promise<T>): Promise<T> {
  const key = at(orgId, collection);
  underway.set(key, (underway.get(key) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = (underway.get(key) ?? 1) - 1;
    if (left > 0) underway.set(key, left);
    else underway.delete(key);
  }
}

/** Whether a thing is being added to this collection right now, in this process. */
export const filingUnderway = (orgId: string, collection: string): boolean => underway.has(at(orgId, collection));

/** Look for a type and make it if there is none: one at a time per type
 *  collection. Nothing that waits on other people's code runs inside a turn. */
export function inTypeTurn<T>(orgId: string, typeCollection: string, work: () => Promise<T>): Promise<T> {
  return platform().exclusive.serial(`inventory:type:${orgId}:${typeCollection}`, work);
}
