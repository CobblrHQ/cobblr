// Deleting a place, and putting it back.
//
// A delete cascades down the tree (parent_id on delete cascade), and nothing
// in the database knows what was kept in those places: a thing's place is a
// placement row plus the legacy location_id, and neither has a foreign key to
// the location. So a delete takes everything out through the placement seam
// (the same door a person's own "take it out" uses), once the place itself is
// gone, or every thing kept there would go on pointing at a place that no
// longer exists (#4115).
//
// Before any of that, it writes down what is about to go: every place in the
// subtree, whole rows with their ids, and where each thing inside them was.
// Undo puts that back: the same ids, so labels, links and the floor plan all
// find their places again, and each thing back where it was unless someone
// has put it somewhere else since. Every door reaches the same undo: the
// page's Undo button, and the assistant's, which restores the one row it knew
// about through the writer and so finds this record by that row's id.
import type { MergedInto } from "./place-gone.js";
import { restoredName } from "./siblings.js";
import { withPlaceLock } from "@cobblr/platform-contract/place-lock";
import { platform, restoreRowTree } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import { testFaultHere, testPauseHere } from "@cobblr/platform-contract/test-faults";
import { ownedByOrigin, type DeleteOrigin } from "@cobblr/platform-contract/delete-origins";
import type { CoreLocationsDB } from "../db.js";

const LOCATION = "core-locations:location";
const TABLE = "core_locations_locations";

type Db = Kysely<CoreLocationsDB>;

interface KeptPlacement {
  containee: { kind: string; id: string };
  container: string;
  slot: string | null;
  position: unknown;
}

async function dbOf(orgId: string): Promise<Db> {
  return (await platform().tenants.getDb(orgId)) as unknown as Db;
}

/** The place and every place under it, root first. */
export async function withDescendants(db: Db, rootId: string): Promise<string[]> {
  const all = [rootId];
  let frontier = [rootId];
  while (frontier.length) {
    const children = await db.selectFrom(TABLE).select("id").where("parent_id", "in", frontier).execute();
    frontier = children.map((c) => c.id).filter((id) => !all.includes(id));
    all.push(...frontier);
  }
  return all;
}

async function placementsIn(orgId: string, ids: string[]): Promise<KeptPlacement[]> {
  const out: KeptPlacement[] = [];
  for (const id of ids) {
    const inside = await platform().placement.contents({ orgId, container: { kind: LOCATION, id } });
    for (const c of inside) {
      out.push({ containee: { kind: c.kind, id: c.id }, container: id, slot: c.slot ?? null, position: c.position ?? null });
    }
  }
  return out;
}

/** What deleting this place would take with it: the places inside it (not
 *  counting itself) and the things kept anywhere in there. */
export async function whatGoesWith(orgId: string, rootId: string): Promise<{ places: number; things: number }> {
  const ids = await withDescendants(await dbOf(orgId), rootId);
  const things = (await placementsIn(orgId, ids)).filter((p) => p.containee.kind !== LOCATION).length;
  return { places: ids.length - 1, things };
}

/** Delete a place and everything inside it, keeping what an undo needs.
 *  Null when there is no such place; "places_inside" when `onlyWithoutPlacesInside`
 *  and the place, read under the tree lock, has places in it.
 *
 *  It holds the workspace's tree lock from reading what is inside to the last
 *  row, so a shelf moved or made in there meanwhile either lands first and is
 *  kept for the undo, or waits and finds the place gone. A thing filed in as it
 *  goes is caught by the sweep after the commit (#4115, locations pass 4): a
 *  delete that read the room before a shelf moved in let the cascade take the
 *  shelf, and its things went on naming a place no longer there, with no undo. */
export async function deletePlace(
  orgId: string,
  rootId: string,
  deletedBy: string | null,
  /** Where its things went, when it was emptied into another and deleted:
   *  an old label for it then says so (#8884). */
  mergedInto?: MergedInto,
  onlyWithoutPlacesInside = false,
  /** An Undo's delete of a place it made: one a person has since put things
   *  in is kept, never emptied (#9423). */
  keepIfThingsInside = false,
  /** A delete by code (the writer's): refused, under the tree lock, when
   *  anything is inside that `origin` did not make, by that origin's own
   *  records (#4115). Asked first and deleted after, a shelf put in between
   *  went too. */
  machine?: { origin?: DeleteOrigin },
): Promise<{ name: string; places: number; things: number } | null | "places_inside" | "things_inside" | "held_inside"> {
  const db = await dbOf(orgId);
  // THE PLACE GOES FIRST (#4115). Things come out only once its delete has
  // committed: taken out first, on the placement seam's own connections, a
  // delete that then failed left the place standing and everything kept there
  // unplaced. A crash between the commit and the taking out leaves things
  // naming a place that is gone, which placement.finish-place-deletes takes
  // out; the record kept for Undo already holds where each one was.
  let kept = false;
  let done;
  try {
  done = await withPlaceLock(db, "delete a place", async (trx) => {
    const visible = await withDescendants(trx, rootId);
    const setting = await sql<{ reader: string | null }>`select current_setting('cobblr.reader', true) as reader`.execute(trx);
    const reader = setting.rows[0]?.reader ?? "";
    let ids: string[];
    try {
      await sql`select set_config('cobblr.reader', '', true)`.execute(trx);
      ids = await withDescendants(trx, rootId);
    } finally {
      await sql`select set_config('cobblr.reader', ${reader}, true)`.execute(trx);
    }
    if (ids.some((id) => !visible.includes(id))) return "held_inside" as const;
    const rows = (await trx.selectFrom(TABLE).selectAll().where("id", "in", ids).orderBy("depth").execute()) as Array<
      Record<string, unknown> & { id: string; name: string }
    >;
    const root = rows.find((r) => r.id === rootId);
    if (!root) return null;
    await testPauseHere("core-locations.place-delete-after-read", orgId);
    if (onlyWithoutPlacesInside && ids.length > 1) return "places_inside" as const;
    const placements = await placementsIn(orgId, ids);
    const things = placements.filter((p) => p.containee.kind !== LOCATION);
    if (keepIfThingsInside && things.length) return "things_inside" as const;
    if (machine) {
      const inside = [...ids.filter((x) => x !== rootId).map((id) => ({ kind: LOCATION, id })), ...things.map((t) => t.containee)];
      const owned = await ownedByOrigin(orgId, machine.origin, inside);
      if (inside.some((t) => !owned.has(t.id))) return "held_inside" as const;
    }
    const details = { name: root.name, rows, placements, merged_into: mergedInto ?? null };
    await platform().deletedRecords.keep(orgId, LOCATION, rootId, root, details, deletedBy);
    kept = true;
    testFaultHere("core-locations.place-delete-fails", orgId);
    await trx.deleteFrom(TABLE).where("id", "=", rootId).execute();
    return { root, ids, details, things };
  });
  } catch (err) {
    // Nothing was deleted, so nothing is in Recently deleted.
    if (kept) await platform().deletedRecords.forget(orgId, LOCATION, rootId).catch(() => undefined);
    throw err;
  }
  if (!done || done === "places_inside" || done === "things_inside" || done === "held_inside") return done;
  testFaultHere("core-locations.place-delete-dies-after-commit", orgId);
  for (const t of done.things) await platform().placement.remove({ orgId, containee: t.containee });

  // Filed in after the read above: taken out now the places are gone, and kept
  // for the undo with the rest.
  const late = (await placementsIn(orgId, done.ids)).filter((p) => p.containee.kind !== LOCATION);
  if (late.length) {
    for (const t of late) await platform().placement.remove({ orgId, containee: t.containee });
    const details = { ...done.details, placements: [...done.details.placements, ...late] };
    await platform().deletedRecords.keep(orgId, LOCATION, rootId, done.root, details, deletedBy);
  }
  // event-loss-ok: Placement has its own retained event; this is an optional place-description or layout notice, not a movement of stock.
  void platform().events.emit("core-locations.location.deleted", { orgId, locationId: rootId });
  return { name: done.root.name, places: done.ids.length - 1, things: done.things.length + late.length };
}

/** Put a deleted place back, with every place that went with it and each
 *  thing where it was. Null when this place was not deleted (or was deleted
 *  too long ago to come back). `leftWhereTheyAre` counts things someone has
 *  put somewhere else since: an undo does not take them back out. */
export async function restoreDeletedPlace(
  orgId: string,
  rootId: string,
): Promise<{ name: string; places: number; things: number; leftWhereTheyAre: number; renamedFrom?: string } | null> {
  const db = await dbOf(orgId);
  const saved = await platform().deletedRecords.get(orgId, LOCATION, rootId);
  const kept = saved?.details as { name: string; rows: unknown; placements: unknown } | null;
  if (!kept) return null;
  const rows = ((typeof kept.rows === "string" ? JSON.parse(kept.rows) : kept.rows) ?? []) as Array<
    Record<string, unknown> & { id: string; parent_id: string | null; depth: number }
  >;
  const placements = ((typeof kept.placements === "string" ? JSON.parse(kept.placements) : kept.placements) ??
    []) as KeptPlacement[];
  const root = rows.find((r) => r.id === rootId);
  if (!root) return null;

  const was = String(root.name);
  // Its name is chosen and its rows written back under the tree lock (#7921):
  // a place made under that name in between would otherwise sit beside it.
  const name = await withPlaceLock(db, "undo a delete", async (tx) => {
    // The place it was in may have gone since. Then it comes back at the top,
    // with the places inside it keeping their shape under it.
    const parentGone =
      root.parent_id && !(await tx.selectFrom(TABLE).select("id").where("id", "=", root.parent_id).executeTakeFirst());
    const shift = parentGone ? root.depth : 0;
    // One place never holds two of one name (siblings.ts): a place made since
    // under the same name keeps it, and this one comes back as "(restored)",
    // with its id, so its label still finds it (#4115).
    const into = parentGone ? null : root.parent_id;
    const chosen = await restoredName(tx, into, was, rootId);
    for (const row of [...rows].sort((a, b) => a.depth - b.depth)) {
      const image = { ...row, depth: row.depth - shift, ...(parentGone && row.id === rootId ? { parent_id: null } : {}), ...(row.id === rootId ? { name: chosen } : {}) };
      await restoreRowTree(tx, TABLE, { image }, "core_locations_");
    }
    return chosen;
  });

  let things = 0;
  let leftWhereTheyAre = 0;
  for (const p of placements) {
    const now = await platform().placement.containerOf({ orgId, containee: p.containee }).catch(() => null);
    if (now) {
      if (p.containee.kind !== LOCATION) leftWhereTheyAre++;
      continue;
    }
    try {
      await platform().placement.place({
        orgId,
        containee: p.containee,
        container: { kind: LOCATION, id: p.container },
        slot: p.slot,
        ...(p.position ? { position: p.position as never } : {}),
      });
      if (p.containee.kind !== LOCATION) things++;
    } catch {
      // The thing itself was deleted since: nothing to put back.
    }
  }
  await platform().deletedRecords.forget(orgId, LOCATION, rootId);
  // event-loss-ok: Placement has its own retained event; this is an optional place-description or layout notice, not a movement of stock.
  void platform().events.emit("core-locations.location.updated", { orgId, locationId: rootId });
  return { name, places: rows.length - 1, things, leftWhereTheyAre, ...(name !== was ? { renamedFrom: was } : {}) };
}
