import { platform, registerRowHistoryWriter, type ResolvedEntity } from "@cobblr/platform-contract";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
import type { Db } from "../db.js";
import { receiptRows } from "../receipts.js";

const KIND = "customer-material:receipt";
let registered = false;

type Row = Awaited<ReturnType<ReturnType<typeof receiptRows>["execute"]>>[number];

function resolved(r: Row): ResolvedEntity {
  const { __list_total: _t, ...row } = r;
  return {
    kind: KIND, id: r.id,
    title: r.receipt_number,
    detailUrl: `/customer-material/${r.id}`,
    fields: { ...row, qty_here: Number(r.qty_here), qty_received: Number(r.qty_received), qty_processed: Number(r.qty_processed), qty_consumed: Number(r.qty_consumed), qty_lost: Number(r.qty_lost) } as Record<string, unknown>,
  };
}

export function registerResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter(KIND, "customer_material_receipts");
  platform().entities.registerResolver(KIND, async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Db;
    const row = await receiptRows(db, { unreadable: undefined }).where("r.id", "=", id).executeTakeFirst();
    return row ? resolved(row) : null;
  });
  platform().entities.registerListResolver("customer-material:receipt", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Db;
    const customer = query.filter?.customer_name;
    const q = receiptRows(db, { q: query.q, unreadable: query.unreadable, ...(typeof customer === "string" ? { customer } : {}) });
    const rows = ((await groupListRows(db, q, query)) as Row[] | null) ?? await q.limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute();
    return { items: rows.map(resolved), ...(rows[0]?.__list_total ? { total: Number(rows[0].__list_total) } : {}) };
  });
}
