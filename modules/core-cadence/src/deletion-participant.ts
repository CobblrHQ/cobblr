// A record's consumption history is part of the record: kept while it sits in
// Recently deleted, gone when it is deleted for good. The rows a filing made on
// its own go along when an assistant takes the record back (#10085); what a
// person recorded counts as using it.
import { platform, type EntityRef } from "@cobblr/platform-contract";
import { dbIfTable } from "@cobblr/platform-contract/table-if-there";
import { sql } from "kysely";
import type { CoreCadenceDB } from "./db.js";

/** Written by Cobblr as part of filing; "manual", "list" and "checkin" are a person. */
const ON_ITS_OWN: readonly string[] = ["scan", "wire"];

export function registerDeletedCadence(): void {
  const eventsOf = async (orgId: string, ref: EntityRef) => {
    const db = await dbIfTable<CoreCadenceDB>(orgId, "core_cadence_events");
    return db ? db.selectFrom("core_cadence_events").select(["id", "source", "created_at"]).where("entity_id", "=", ref.id).execute() : [];
  };
  platform().deletedRecords.registerParticipant("core-cadence.ledger", {
    snapshot: (orgId, ref) => eventsOf(orgId, ref),
    // The rows stay where they are until the record is deleted for good.
    restore: async () => {},
    purge: async (orgId, ref, image) => {
      const events = await dbIfTable<CoreCadenceDB>(orgId, "core_cadence_events");
      for (const row of image as Array<{ id: string }>) await events?.deleteFrom("core_cadence_events").where("id", "=", row.id).where("entity_id", "=", ref.id).execute();
      const signals = await dbIfTable<{ core_cadence_signals: unknown }>(orgId, "core_cadence_signals");
      if (signals) await sql`delete from core_cadence_signals where entity_id = ${ref.id}`.execute(signals);
    },
    broughtWith: async (orgId, ref, { until }) => ({
      rows: [
        { table: "core_cadence_events", ids: (await eventsOf(orgId, ref)).filter((e) => ON_ITS_OWN.includes(e.source) && new Date(e.created_at) <= until).map((e) => e.id) },
        // Only the sweeper writes these, about the history above.
        { table: "core_cadence_signals", ids: [ref.id] },
      ],
      files: [],
    }),
  });
}
