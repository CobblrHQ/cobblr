// The scan item a record was filed from goes back to the inbox when an
// assistant takes that record back (#10085).
import { platform, type EntityRef } from "@cobblr/platform-contract";
import { dbIfTable } from "@cobblr/platform-contract/table-if-there";
import type { CoreScanDB } from "./db.js";
import { isOfTheIntake } from "./services/intake-of.js";
import { reopenItem } from "./services/reopen-item.js";
import { appendScanHistory } from "./services/scan-history.js";

export function registerDeletedIntake(): void {
  const itemsOf = async (orgId: string, ref: EntityRef) => {
    const db = await dbIfTable<CoreScanDB>(orgId, "core_scan_inbox_items");
    return db ? db.selectFrom("core_scan_inbox_items").select(["id", "status", "image_file_id", "catalog_image_file_id", "suggested_metadata"]).where("target_entity_id", "=", ref.id).execute() : [];
  };
  const suggestionsOf = async (orgId: string, ref: EntityRef) => {
    const db = await dbIfTable<CoreScanDB>(orgId, "core_scan_record_photo_suggestions");
    return db ? db.selectFrom("core_scan_record_photo_suggestions").select(["entity_id", "status"]).where("entity_id", "=", ref.id).execute() : [];
  };
  const searchesOf = async (orgId: string, ref: EntityRef) => {
    const db = await dbIfTable<CoreScanDB>(orgId, "core_scan_record_photo_searches");
    return db ? db.selectFrom("core_scan_record_photo_searches").select(["entity_id", "used_url"]).where("entity_id", "=", ref.id).execute() : [];
  };
  // A picture looked for or offered to the record: part of it until a person
  // takes one or says no.
  platform().deletedRecords.registerParticipant("core-scan.record-photos", {
    snapshot: async (orgId, ref) => [...(await suggestionsOf(orgId, ref)), ...(await searchesOf(orgId, ref))],
    restore: async () => {},
    purge: async (orgId, ref) => {
      const suggestions = await dbIfTable<CoreScanDB>(orgId, "core_scan_record_photo_suggestions");
      await suggestions?.deleteFrom("core_scan_record_photo_suggestions").where("entity_id", "=", ref.id).execute();
      const searches = await dbIfTable<CoreScanDB>(orgId, "core_scan_record_photo_searches");
      await searches?.deleteFrom("core_scan_record_photo_searches").where("entity_id", "=", ref.id).execute();
    },
    broughtWith: async (orgId, ref) => ({
      rows: [
        { table: "core_scan_record_photo_suggestions", ids: (await suggestionsOf(orgId, ref)).filter((s) => s.status !== "applied" && s.status !== "declined").map(() => ref.id) },
        { table: "core_scan_record_photo_searches", ids: (await searchesOf(orgId, ref)).filter((s) => !s.used_url).map(() => ref.id) },
      ],
      files: [],
    }),
  });
  platform().deletedRecords.registerParticipant("core-scan.intake", {
    snapshot: (orgId, ref) => itemsOf(orgId, ref),
    // A record restored later leaves its item where it now is: filing it again
    // is the person's call.
    restore: async () => {},
    broughtWith: async (orgId, ref, intake) => {
      const items = (await itemsOf(orgId, ref)).filter((i) => isOfTheIntake(i, intake));
      return {
        rows: [{ table: "core_scan_inbox_items", ids: items.map((i) => i.id) }],
        files: items.flatMap((i) => [i.image_file_id, i.catalog_image_file_id]).filter((f): f is string => !!f),
      };
    },
    // Back to the inbox to be filed again, never away with the record. The
    // judgement let only the assistant's own items through.
    takeBack: async (orgId, ref) => {
      const db = await dbIfTable<CoreScanDB>(orgId, "core_scan_inbox_items");
      if (!db) return;
      for (const item of await itemsOf(orgId, ref)) {
        await reopenItem(db, item.id, { by: null, by_name: "Your assistant", at: new Date().toISOString() }, orgId);
        await appendScanHistory(db, item.id, { action: "unconfirm", note: "commit reverted; created entry removed" });
      }
    },
  });
}
