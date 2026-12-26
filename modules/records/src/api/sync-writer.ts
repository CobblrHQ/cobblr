// In-process entity writer for records:record: the door the platform's own
// actions use on a record without an HTTP request. It exists for retire and
// unretire (a book given away, a film sold: platform:mark-gone), and carries
// the create, update and delete the other kinds' writers carry.

import { findRowIdByKey, mergeRowMetadata, platform, restoreRow, rowVersionOf, snapshotRow, snapshotRowTree, restoreRowTree, updateRowAt } from "@cobblr/platform-contract";
import { invalidBodyMessage } from "@cobblr/platform-contract/invalid-body";
import { storedPicture } from "@cobblr/platform-contract/image-reference";
import type { Kysely, Updateable } from "kysely";
import { withMetadataMerged } from "@cobblr/platform-contract/entity-metadata";
import type { RecordsDB } from "../db.js";
import { RecordCreate, RecordUpdate } from "./records.js";

let registered = false;

const asStr = (v: unknown): string | null => (v == null || v === "" ? null : String(v));

type RecordPatch = Updateable<RecordsDB["records_records"]>;

/** The fields, held to what the page's route holds a body to. The picture is read by this writer itself, an empty
 *  text or place is none, and keys the schema does not know (instance) pass through untouched. */
function checked(fields: Record<string, unknown>, creating: boolean): Record<string, unknown> {
  const { image_path: _picture, metadata, ...rest } = fields;
  const body: Record<string, unknown> = { ...rest, ...(metadata == null ? {} : { metadata }) };
  if (body.name !== undefined) body.name = String(body.name);
  for (const k of ["notes", "location_id"]) if (body[k] !== undefined) body[k] = asStr(body[k]);
  if (creating) body.name ??= "Untitled";
  const parsed = creating ? RecordCreate.safeParse(body) : RecordUpdate.safeParse(body);
  if (!parsed.success) throw new Error(invalidBodyMessage(parsed.error.issues));
  const { metadata: _bag, ...given } = parsed.data;
  return { ...fields, ...given };
}

/** The columns a write names; custom fields MERGE into the live bag, so one
 *  saved field never wipes the rest (withMetadataMerged, #3625). */
function patchOf(raw: Record<string, unknown>): RecordPatch {
  const fields = checked(raw, false);
  const patch: Record<string, unknown> = {};
  if (fields.name !== undefined) patch.name = String(fields.name);
  if (fields.notes !== undefined) patch.notes = asStr(fields.notes);
  if (fields.location_id !== undefined) patch.location_id = asStr(fields.location_id);
  if (fields.image_path !== undefined) patch.image_path = storedPicture(fields.image_path);
  return withMetadataMerged({ ...patch, ...(fields.metadata !== undefined ? { metadata: fields.metadata ?? {} } : {}) }) as unknown as RecordPatch;
}

export function registerRecordsWriter(): void {
  if (registered) return;
  registered = true;

  const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<RecordsDB>;

  platform().entities.registerWriter("records:record", {
    table: "records_records",
    snapshotDeletion: async (orgId, id) => snapshotRowTree(await platform().tenants.getDb(orgId), "records_records", id, "records_"),
    restoreDeletion: async (orgId, snapshot) => restoreRowTree(await platform().tenants.getDb(orgId), "records_records", snapshot, "records_"),
    findByKey: async (orgId, key, value) => findRowIdByKey(await platform().tenants.getDb(orgId), "records_records", key, value),
    mergeMetadata: async (orgId, id, fields) => mergeRowMetadata(await platform().tenants.getDb(orgId), "records_records", id, fields),

    async create(orgId, raw) {
      const fields = checked(raw, true);
      const db = await dbOf(orgId);
      const inserted = await db
        .insertInto("records_records")
        .values({
          instance: String(fields.instance ?? "records"),
          name: String(fields.name ?? "Untitled"),
          notes: asStr(fields.notes),
          location_id: asStr(fields.location_id),
          image_path: fields.image_path === undefined ? null : storedPicture(fields.image_path),
          metadata: (fields.metadata ?? {}) as Record<string, unknown>,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return inserted.id;
    },

    async update(orgId, id, fields) {
      const db = await dbOf(orgId);
      await db.updateTable("records_records").set({ ...patchOf(fields), updated_at: new Date() }).where("id", "=", id).execute();
    },

    version: async (orgId, id) => rowVersionOf(await platform().tenants.getDb(orgId), "records_records", id),

    async updateIf(orgId, id, fields, version) {
      return updateRowAt(await dbOf(orgId), "records_records", id, patchOf(fields), version);
    },

    async delete(orgId, id) {
      const db = await dbOf(orgId);
      await db.deleteFrom("records_records").where("id", "=", id).execute();
    },

    /** Something that left is archived: out of the lists, still found by
     *  search, its history kept. How it left is the caller's to note. */
    async retire(orgId, id) {
      const db = await dbOf(orgId);
      await db.updateTable("records_records").set({ archived: true, updated_at: new Date() }).where("id", "=", id).execute();
    },

    async unretire(orgId, id) {
      const db = await dbOf(orgId);
      await db.updateTable("records_records").set({ archived: false, updated_at: new Date() }).where("id", "=", id).execute();
    },

    async restore(orgId, image) {
      await restoreRow(await platform().tenants.getDb(orgId), "records_records", image);
    },

    async snapshot(orgId, id) {
      return snapshotRow(await platform().tenants.getDb(orgId), "records_records", id);
    },

    async read(orgId, id) {
      const db = await dbOf(orgId);
      const row = await db.selectFrom("records_records").select(["name", "location_id", "metadata"]).where("id", "=", id).executeTakeFirst();
      return row ? { name: row.name, location_id: row.location_id, metadata: row.metadata } : null;
    },
  });
}
