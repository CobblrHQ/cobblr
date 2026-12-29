import { eventTransaction, keepEvent } from "@cobblr/platform-contract/event-outbox";
// Parts and opening stock brought over from another system. A part is one card
// with no count; each stock row is that card's count in one place.

import { platform } from "@cobblr/platform-contract";
import { ActionRefusal } from "@cobblr/platform-contract/action-refusal";
import { cutoverChanges, registerCutoverLoader, type CutoverValues } from "@cobblr/platform-contract/cutover";
import type { Kysely } from "kysely";
import type { InventoryDB } from "./db.js";
import { stockDeltaIn, afterStockDelta } from "./api/action-handlers.js";
import { addHolding, cardIdOf, holdingsCtxForPart, placesOf } from "./api/holdings.js";
import { logPartCreated } from "./api/part-created.js";
import { costOnOwned } from "./owner.js";

const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Kysely<InventoryDB>;

const text = (v: CutoverValues[string] | undefined) => (v === null || v === undefined || v === "" ? null : String(v));

/** The part columns among these values. A name is never blanked: without one,
 *  the number is the name. */
function partColumns(v: CutoverValues, number: string): { name?: string; model_number?: string; unit?: string; cost?: string | null; min_qty?: string | null; manufacturer?: string | null; notes?: string | null } {
  return {
    ...("part_number" in v ? { model_number: number } : {}),
    ...("name" in v ? { name: text(v.name) ?? number } : {}),
    ...("unit" in v ? { unit: text(v.unit) ?? "each" } : {}),
    ...("unit_cost" in v ? { cost: text(v.unit_cost) } : {}),
    ...("reorder_at" in v ? { min_qty: text(v.reorder_at) } : {}),
    ...("manufacturer" in v ? { manufacturer: text(v.manufacturer) } : {}),
    ...("notes" in v ? { notes: text(v.notes) } : {}),
  };
}

async function present(orgId: string, ids: readonly string[]): Promise<Set<string>> {
  const rows = ids.length ? await (await dbOf(orgId)).selectFrom("inventory_parts").select("id").where("id", "in", [...ids]).execute() : [];
  return new Set(rows.map((x) => x.id));
}

export function registerInventoryCutover(): void {
  registerCutoverLoader("parts", {
    kind: "inventory:part",
    async load({ orgId, userId }, r) {
      const db = await dbOf(orgId);
      await eventTransaction(orgId, db, async (trx, log) => {
        const had = await trx.selectFrom("inventory_parts").selectAll().where("id", "=", r.record_id).forUpdate().executeTakeFirst();
        if (!had) {
          const columns = partColumns(r.values, r.external_id);
          // check-then-insert: the id was made for this record alone, and one load runs at a time (core_import_cutover_runs_one_idx).
          await trx.insertInto("inventory_parts").values({ id: r.record_id, name: r.external_id, ...columns, qty: "0" }).execute();
          await logPartCreated(orgId, r.record_id, { name: r.values.name || r.values.part_number, qty: 0, instance: "inventory" }, userId, log);
          await keepEvent(trx, `inventory:${r.record_id}`, "inventory.part.created", { orgId, partId: r.record_id });
          return;
        }
        const changed = partColumns(cutoverChanges(r.values, r.before), r.external_id);
        if (Object.keys(changed).length) {
          await trx.updateTable("inventory_parts").set({ ...changed, updated_at: new Date() }).where("id", "=", r.record_id).execute();
          await log({ orgId, userId, action: "part_updated", ref: { module: "inventory", entityType: "part", entityId: r.record_id }, diff: changed, before: had as unknown as Record<string, unknown> });
        }
        return;
      });

      return { record_id: r.record_id };
    },
    present,
    totals: async () => ({}),
  });

  registerCutoverLoader("stock", {
    kind: "inventory:part",
    async load({ orgId, userId, source }, r) {
      const db = await dbOf(orgId);
      const place = r.refs.location ?? null;
      let id = r.before !== null && (await present(orgId, [r.record_id])).size ? r.record_id : null;
      if (!id) {
        const c = await holdingsCtxForPart(orgId, userId, r.refs.part_number!);
        if (!c) throw new ActionRefusal(`Part ${r.values.part_number} is not here any more.`);
        const card = await cardIdOf(c, r.refs.part_number!);
        const places = await placesOf(c, card);
        const own = await db.selectFrom("inventory_parts").select(["location_id", "qty"]).where("id", "=", card).executeTakeFirstOrThrow();
        if (place && places.has(place)) id = places.get(place)!;
        // The card itself holds the row with no place, and the first place it is given.
        else if (!place || (!own.location_id && Number(own.qty) === 0)) id = card;
        else {
          const held = await addHolding(c, card, { location_id: place, qty: 0 });
          if ("error" in held) throw new ActionRefusal(held.error.message);
          id = held.id;
        }
      }
      const row = await db.selectFrom("inventory_parts").select(["qty", "location_id", "cost", "owner_name"]).where("id", "=", id).executeTakeFirstOrThrow();
      if (place && row.location_id !== place) {
        await platform().placement.place({ orgId, containee: { kind: "inventory:part", id }, container: { kind: "core-locations:location", id: place } });
      }
      const changed = cutoverChanges(r.values, r.before);
      if ("unit_cost" in changed && changed.unit_cost !== null) {
        if (row.owner_name) throw new ActionRefusal(costOnOwned(row.owner_name));
        await db.updateTable("inventory_parts").set({ cost: String(changed.unit_cost), updated_at: new Date() }).where("id", "=", id).execute();
      }
      if ("qty" in changed) {
        if (row.owner_name) throw new ActionRefusal("Opening stock records stock owned by the shop. Customer stock follows its custody receipt.");
        const movement = await db.transaction().execute(async (trx) => {
          const locked = await trx.selectFrom("inventory_parts").select("metadata").where("id", "=", id!).forUpdate().executeTakeFirstOrThrow();
          const md = (locked.metadata ?? {}) as Record<string, unknown>;
          const balances = { ...(md.cutover_openings as Record<string, number> | undefined) };
          const key = JSON.stringify([source, r.external_id]);
          const previous = balances[key] ?? Number(r.before?.qty ?? 0);
          const delta = Number(r.values.qty) - previous;
          const moved = delta ? await stockDeltaIn(trx, orgId, { partId: id!, delta, reason: "opening stock", sourceKind: "core-import:cutover", sourceId: r.external_id, correction: true, exact: true }) : null;
          if (moved && moved.ok === false) throw new ActionRefusal(String(moved.error ?? "Opening stock was not changed."));
          balances[key] = Number(r.values.qty);
          await trx.updateTable("inventory_parts").set({ metadata: platform().db.mergeJsonb("metadata", { cutover_openings: balances }) as never }).where("id", "=", id!).execute();
          return moved;
        });
        if (movement) await afterStockDelta(db, orgId, "opening stock", movement);
      }
      return { record_id: id };
    },
    present,
    async totals(orgId, ids) {
      const rows = ids.length ? await (await dbOf(orgId)).selectFrom("inventory_parts").select(["qty", "cost"]).where("id", "in", [...ids]).execute() : [];
      return { qty: rows.reduce((s, p) => s + Number(p.qty), 0), value: rows.reduce((s, p) => s + Number(p.qty) * Number(p.cost ?? 0), 0) };
    },
  });
}
