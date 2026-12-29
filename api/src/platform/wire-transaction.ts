import { randomUUID } from "node:crypto";
import { sql, type Kysely, type Transaction } from "kysely";
import { platform, type EventDelivery } from "@cobblr/platform-contract";
import type { TenantDB } from "../db/tenant-schema.js";
import { meta } from "../db/meta.js";
import { matchingWireBindings } from "./wires.js";
import { producerReceiptId, recordWireEvent, transientWireEvent } from "./wire-receipts.js";

export async function stageEvent(db: unknown, name: string, data: unknown, upstream?: EventDelivery): Promise<EventDelivery | undefined> {
  if (transientWireEvent(name)) return upstream;
  const payload = data as Record<string, unknown>;
  if (typeof payload?.orgId !== "string") throw new Error("A staged event needs its workspace id.");
  const orgId = payload.orgId;
  const trx = db as Transaction<TenantDB>;
  if (!trx?.isTransaction) throw new Error("Stage an event on the transaction that writes its change.");
  const delivery: EventDelivery = { ...(upstream ?? { id: randomUUID(), completed: [], acknowledge: async () => {} }), occurredAt: upstream?.occurredAt ?? new Date().toISOString() };
  const bindings = await matchingWireBindings(name, orgId, payload, delivery, trx);
  if (!bindings.length) return { ...delivery, receiptId: null };
  const id = producerReceiptId(orgId, name, delivery.id);
  // Held until the business transaction ends: an absent marker then means rollback,
  // never a transaction that has not reached its marker write yet.
  await sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`.execute(trx);
  const marker = await trx.selectFrom("platform_local").select("key").where("key", "=", `wire-event:${id}`).executeTakeFirst();
  const recorded = await recordWireEvent(orgId, name, payload, bindings, delivery, { id, status: "staged", replaceRolledBack: !marker });
  if (!recorded) return { ...delivery, receiptId: null };
  await sql`insert into platform_local (key, value) values (${`wire-event:${id}`}, 'true'::jsonb) on conflict (key) do nothing`.execute(trx);
  return { ...delivery, receiptId: id };
}

export async function activateStagedEvent(orgId: string, id: string, workspaceDb?: unknown): Promise<boolean> {
  const db = (workspaceDb ?? await platform().tenants.getDb(orgId)) as Kysely<TenantDB>;
  return db.transaction().execute(async trx => {
    const lock = (await sql<{ held: boolean }>`select pg_try_advisory_xact_lock(hashtextextended(${id}, 0)) as held`.execute(trx)).rows[0];
    if (!lock?.held) return false;
    const marker = await trx.selectFrom("platform_local").select("key").where("key", "=", `wire-event:${id}`).executeTakeFirst();
    // SECOND-CONNECTION: the shared receipt is written before the marker goes; the other order loses the event when the process stops in between.
    await sql`update wire_event_receipts set status = ${marker ? "pending" : "rolled_back"}, updated_at = now()
      where id = ${id}::uuid and org_id = ${orgId}::uuid and status = 'staged'`.execute(meta);
    if (marker) await trx.deleteFrom("platform_local").where("key", "=", marker.key).execute();
    return !!marker;
  });
}
