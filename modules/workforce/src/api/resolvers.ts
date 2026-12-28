// Lets other modules and core-views read workers without knowing the tables.
// Badge codes, linked logins and PINs are never part of what is resolved.
import { platform, textSearchWhere, type ResolvedEntity } from "@cobblr/platform-contract";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
import type { Kysely } from "kysely";
import type { WorkforceDB } from "../db.js";
import { syncWorkerNames } from "./workers.js";
import { byName } from "@cobblr/platform-contract/name-order";

const COLUMNS = ["id", "name", "employee_no", "active", "notes", "metadata", "crew_id", "shift_id", "default_pay_code_id"] as const;

let registered = false;

export function registerWorkforceResolvers(): void {
  if (registered) return;
  registered = true;

  platform().entities.registerResolver("workforce:worker", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<WorkforceDB>;
    await syncWorkerNames(db, orgId);
    const row = await db.selectFrom("workforce_workers").select(COLUMNS).where("id", "=", id).executeTakeFirst();
    return row ? resolved(row) : null;
  });

  platform().entities.registerListResolver("workforce:worker", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<WorkforceDB>;
    await syncWorkerNames(db, orgId);
    let q = db.selectFrom("workforce_workers").select(COLUMNS);
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["name", "employee_no", "notes"] })!);
    const rows = (await groupListRows(db, q.orderBy(byName("name")), query)) ?? (await q.orderBy(byName("name")).orderBy("id").limit(Math.min(query.limit ?? 100, 500)).offset(query.offset ?? 0).execute());
    return { items: rows.map(resolved) };
  });
}

function resolved(row: {
  id: string; name: string; employee_no: string | null; active: boolean; notes: string | null; metadata: unknown;
  crew_id: string | null; shift_id: string | null; default_pay_code_id: string | null;
}): ResolvedEntity {
  const { id, metadata, ...fields } = row;
  return {
    kind: "workforce:worker",
    id,
    title: row.name,
    subtitle: row.employee_no ?? undefined,
    detailUrl: `/workforce/workers/${id}`,
    fields: { ...fields, metadata: metadata as Record<string, unknown> },
  };
}
