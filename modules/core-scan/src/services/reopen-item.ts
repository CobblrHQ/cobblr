import { keepEvent, deliverKeptEvents } from "@cobblr/platform-contract/event-outbox";
import { inboxSourceRef } from "../cadence-events.js";
// A filed scan goes back to the inbox: Undo on the card, and an assistant
// taking the record back (#10085). One write, so neither leaves what the other
// clears.
import type { Kysely } from "kysely";
import type { CoreScanDB } from "../db.js";
import { FILED_INTO_KEY } from "@cobblr/platform-contract/scan-triage";
import { mergeMeta } from "./metadata.js";
import { ARRIVED_DAMAGED_KEY } from "@cobblr/platform-contract/scan-arrived-damaged";
import { FILED_BY_KEY } from "@cobblr/platform-contract/scan-recovery";
import { RAN_OUT_KEY } from "./ran-out.js";
import { SENDING_BACK_KEY, SENT_BACK_KEY, type ActOnRow } from "./who-did-it.js";

export async function reopenItem(db: Kysely<CoreScanDB>, id: string, act: ActOnRow, orgId: string) {
  const write = async (trx: Kysely<CoreScanDB>) => {
    const row = await trx
    .updateTable("core_scan_inbox_items")
    .set({
      status: "pending",
      target_module: null,
      target_kind: null,
      target_entity_id: null,
      resolved_at: null,
      // The receipt-order linkage STAYS: the order line is a fact about the
      // receipt, born at parse, and filing this row again must claim that same
      // line. Only what the filing added comes off; every other pass's keys stay.
      suggested_metadata: mergeMeta({ [SENT_BACK_KEY]: act }, ["attached_to", FILED_INTO_KEY, RAN_OUT_KEY, SENDING_BACK_KEY, FILED_BY_KEY, ARRIVED_DAMAGED_KEY, "already_gone"]) as never,
      updated_at: new Date(),
    })
    .where("id", "=", id)
    .returningAll()
    .executeTakeFirstOrThrow();
    await keepEvent(trx, `core-scan:${id}`, "core-scan.stock.retracted", { orgId, source_ref: inboxSourceRef(id) });
    return row;
  };
  if (db.isTransaction) return write(db);
  const row = await db.transaction().execute(write);
  await deliverKeptEvents(orgId, db, [`core-scan:${id}`]);
  return row;
}
