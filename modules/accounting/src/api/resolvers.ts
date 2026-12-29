// The chart of accounts for search, pickers and views: number, name and type,
// never a balance. Entries and reports are not record kinds on purpose: any
// member can list a kind, and the books are for the admin tier.
import { platform, registerRowHistoryWriter, textSearchWhere, type ResolvedEntity } from "@cobblr/platform-contract";
import { groupListRows } from "@cobblr/platform-contract/grouped-list";
import type { AccountType, Db } from "../db.js";

const resolved = (a: { id: string; number: string; name: string; type: AccountType; archived: boolean }): ResolvedEntity => ({
  kind: "accounting:account", id: a.id, title: a.name, subtitle: a.number, detailUrl: `/accounting/accounts/${a.id}`,
  fields: { number: a.number, name: a.name, type: a.type, archived: a.archived },
});

let registered = false;
export function registerAccountingResolvers(): void {
  if (registered) return;
  registered = true;
  registerRowHistoryWriter("accounting:account", "accounting_accounts");
  platform().entities.registerResolver("accounting:account", async (orgId, id) => {
    const db = (await platform().tenants.getDb(orgId)) as Db;
    const row = await db.selectFrom("accounting_accounts").selectAll().where("id", "=", id).executeTakeFirst();
    return row ? resolved(row) : null;
  });
  platform().entities.registerListResolver("accounting:account", async (orgId, query) => {
    const db = (await platform().tenants.getDb(orgId)) as Db;
    let q = db.selectFrom("accounting_accounts").selectAll();
    if (query.q?.trim()) q = q.where((eb) => textSearchWhere(eb, query.q, { unreadable: query.unreadable, text: ["number", "name"] })!);
    const ordered = q.orderBy("number").orderBy("id");
    const rows = (await groupListRows(db, ordered, query)) ?? (await ordered.limit(Math.min(query.limit ?? 50, 200)).offset(query.offset ?? 0).execute());
    return { items: rows.map(resolved) };
  });
}
