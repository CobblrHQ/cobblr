import type { EntityWriter } from "@cobblr/platform-contract";
import { heldInside } from "@cobblr/platform-contract/held-inside";
import type { Kysely } from "kysely";
import type { CoreIntegrationsDB } from "../db.js";

/** The connection a mirror belongs to. */
export interface MirrorRef {
  orgId: string;
  connectorRowId: string;
}

/** What a person put in this record that this connection did not bring in:
 *  the records of its kind a delete would take with it (a Garage's Shelf A)
 *  and everything kept in it or in them (the bolts on that shelf), less what
 *  this connection mirrors. A delete of the record takes all of it, so a sync
 *  deletes only a record this is empty for (#4115). */
export async function heldByAPerson(db: Kysely<CoreIntegrationsDB>, ref: MirrorRef, kind: string, _writer: EntityWriter, id: string): Promise<number> {
  const inside = (await heldInside(ref.orgId, kind, id)).map((h) => h.id);
  if (!inside.length) return 0;
  const mirrored = await db
    .selectFrom("core_integrations_synced_records")
    .select("cobblr_entity_id")
    .where("connector_row_id", "=", ref.connectorRowId)
    .where("deleted_at", "is", null)
    .where("cobblr_entity_id", "in", inside)
    .execute();
  const ours = new Set(mirrored.map((m) => m.cobblr_entity_id));
  return inside.filter((x) => !ours.has(x)).length;
}

/** Delete a record a sync mirrors, the one door every sync delete takes, so
 *  none can skip what a person put in it: such a record is not deleted, and
 *  how many things it holds comes back (0 when it was deleted, or was already
 *  gone). A failed delete is complete only when the owning writer confirms
 *  absence. Read first so cleanup resumed after a later failure does not
 *  delete twice. */
export async function deleteMirror(args: { db: Kysely<CoreIntegrationsDB>; ref: MirrorRef; kind: string; writer: EntityWriter; id: string }): Promise<number> {
  const { db, ref, kind, writer, id } = args;
  if (writer.read && await writer.read(ref.orgId, id) === null) return 0;
  const held = await heldByAPerson(db, ref, kind, writer, id);
  if (held) return held;
  try {
    await writer.delete(ref.orgId, id);
  } catch (err) {
    if (!writer.read || await writer.read(ref.orgId, id) !== null) throw err;
  }
  return 0;
}
