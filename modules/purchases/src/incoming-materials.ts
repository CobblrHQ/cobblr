import type { Kysely } from "kysely";
import type { PurchasesDB } from "./db.js";

export interface IncomingLine {
  part_id: string | null;
  qty: string;
  received_qty: string | null;
  received_at: Date | null;
  shipment_id: string | null;
  order_id: string;
  day: string | null;
  shipment_day: string | null;
}

export function outstandingMaterial(line: IncomingLine) {
  const quantity = line.received_at ? 0 : Math.max(0, Number(line.qty) - Number(line.received_qty ?? 0));
  return line.part_id && quantity > 0 ? [{ part_id: line.part_id, order_id: line.order_id, day: line.shipment_id ? line.shipment_day : line.day, quantity }] : [];
}

export async function readIncomingMaterials(db: Kysely<PurchasesDB>) {
  const lines = await db.selectFrom("purchases_order_items as i")
    .innerJoin("purchases_orders as o", "o.id", "i.order_id")
    .leftJoin("purchases_order_shipments as s", "s.id", "i.shipment_id")
    .select(["i.part_id", "i.qty", "i.received_qty", "i.received_at", "i.shipment_id", "o.id as order_id", "o.expected_arrival as day", "s.expected_arrival as shipment_day"])
    .where("i.received_at", "is", null).where("o.add_to_stock", "=", true).where("o.status", "in", ["ordered", "in-transit"]).where("i.part_id", "is not", null).orderBy("i.id").limit(10001).execute();
  if (lines.length > 10000) return { ok: false, items: [] };
  return { ok: true, items: lines.flatMap(outstandingMaterial) };
}
