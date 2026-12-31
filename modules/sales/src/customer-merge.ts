// Copies of one customer: found, and folded into one when a person says so.
//
// A name typed on an order used to make a customer each time, so a shop may
// hold one buyer many times over. Two customers of one name can also be two
// people, so nothing here runs by itself: the list says who shares a name and
// what tells them apart, and a person picks which stay one.
//
// The merged ones' orders, people, places and notes move to the kept one. An
// email, phone or address the kept one does not have is kept beside its own.
// What was there before is in sales_customer_merges, and the Undo puts it back.

import { sql, type Insertable, type Kysely, type Updateable } from "kysely";
import { platform } from "@cobblr/platform-contract";
import type { CustomerChoice } from "@cobblr/platform-contract/customer-choice";
import { countOf } from "@cobblr/platform-contract/plural";
import { customersToChoose, sameName } from "./customer-match.js";
import { CustomerRefused } from "./customer-relationship.js";
import type { CustomerMergeReceipt, SalesCustomersTable, SalesDB } from "./db.js";

type Db = Kysely<SalesDB>;
export interface SameName { name: string; customers: Array<CustomerChoice & { order_count: number }> }
const MOST_GROUPS = 50;
const stored = sameName(sql.ref("name"));

/** Names held by more than one customer of this list, the most copies first. */
export async function customersOfOneName(db: Db, instance: string): Promise<{ groups: SameName[]; total: number }> {
  const found = await db.selectFrom("sales_customers").where("instance", "=", instance).groupBy(stored).having(sql<boolean>`count(*) > 1`)
    .select([sql<string[]>`array_agg(id::text)`.as("ids"), sql<string>`count(*) over()`.as("total")]).orderBy(sql`count(*) desc`).orderBy(stored).limit(MOST_GROUPS).execute();
  const ids = found.flatMap((g) => g.ids);
  if (!ids.length) return { groups: [], total: 0 };
  const everyone = await customersToChoose(db, ids);
  const counts = await db.selectFrom("sales_orders").select(["customer_id", sql<string>`count(*)`.as("n")]).where("customer_id", "in", ids).groupBy("customer_id").execute();
  const orders = new Map(counts.map((c) => [c.customer_id, Number(c.n)]));
  return {
    total: Number(found[0]!.total),
    groups: found.map((g) => {
      const customers = everyone.filter((c) => g.ids.includes(c.id)).map((c) => ({ ...c, order_count: orders.get(c.id) ?? 0 }));
      return { name: customers[0]?.name.trim() ?? "", customers };
    }),
  };
}

const FILLS = ["email", "phone", "address", "payment_terms", "tax_exempt_number", "credit_limit", "required_specs", "certificate_template"] as const;
const WORD: Record<string, string> = { payment_terms: "payment terms", tax_status: "tax status", tax_exempt_number: "tax exempt number", credit_limit: "credit limit", required_specs: "required specs", certificate_template: "certificate" };
const blank = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
const same = (a: unknown, b: unknown) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
const json = (v: unknown) => JSON.stringify(v ?? null);

async function inOrder(trx: Db, instance: string, keptId: string): Promise<void> {
  // The lock every new order of this list takes, so none is written to a customer on its way out.
  for (const key of [`sales:create:${instance}`, `sales:contacts:${keptId}`, `sales:addresses:${keptId}`]) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
  }
}

export interface Merged { merge_id: string; kept: { id: string; name: string }; merged: number; orders: number; summary: string }

export async function mergeCustomers(db: Db, orgId: string, userId: string | null, keepId: string, others: string[], instance?: string): Promise<Merged> {
  const ids = [...new Set(others)].filter((id) => id !== keepId);
  if (!ids.length) throw new CustomerRefused("Say which customers to merge into this one.", 400, "which_customers");
  const list = await db.selectFrom("sales_customers").select("instance").where("id", "=", keepId).executeTakeFirst();
  if (!list || (instance !== undefined && list.instance !== instance)) throw new CustomerRefused("That customer is not here.", 404, "not_found");
  return platform().activity.transaction(orgId, db, async (trx, log) => {
    await inOrder(trx, list.instance, keepId);
    const rows = await trx.selectFrom("sales_customers").selectAll().select(stored.as("plain_name")).where("instance", "=", list.instance).where("id", "in", [keepId, ...ids]).orderBy("created_at").orderBy("id").forUpdate().execute();
    const kept = rows.find((r) => r.id === keepId);
    const gone = rows.filter((r) => r.id !== keepId);
    if (!kept || gone.length !== ids.length) throw new CustomerRefused("One of those customers is not here any more. Look at the list again.", 409, "not_found");
    const other = gone.find((r) => r.plain_name !== kept.plain_name);
    if (other) throw new CustomerRefused(`${other.name} and ${kept.name} have different names. Give them one name first if they are the same customer.`, 409, "different_names");

    const receipt: CustomerMergeReceipt = { dropped: [], filled: {}, made: { contacts: [], addresses: [] } };
    const now: Record<string, unknown> = { ...kept };
    const differs = new Set<string>();
    const extra: { contacts: Array<{ name: string; email: string | null; phone: string | null }>; addresses: string[] } = { contacts: [], addresses: [] };
    for (const g of gone) {
      const { plain_name: _plain, ...row } = g;
      for (const k of FILLS) if (blank(now[k]) && !blank(g[k])) now[k] = g[k];
      for (const k of ["payment_terms", "tax_status", "tax_exempt_number", "credit_limit", "required_specs", "certificate_template"] as const) if (!blank(g[k]) && !same(g[k], now[k])) differs.add(WORD[k]!);
      if (!blank(g.notes) && !String(now.notes ?? "").includes(g.notes!.trim())) now.notes = [now.notes, g.notes].filter((v) => !blank(v)).join("\n\n");
      now.metadata = { ...g.metadata, ...(now.metadata as Record<string, unknown>) };
      const email = !blank(g.email) && !same(g.email, now.email) ? g.email : null;
      const phone = !blank(g.phone) && !same(g.phone, now.phone) ? g.phone : null;
      if ((email || phone) && !extra.contacts.some((c) => same(c.email, email) && same(c.phone, phone))) extra.contacts.push({ name: g.name.trim(), email, phone });
      if (!blank(g.address) && !same(g.address, now.address) && !extra.addresses.some((a) => same(a, g.address))) extra.addresses.push(g.address!);
      const contacts = await trx.selectFrom("sales_customer_contacts").select(["id", "is_primary"]).where("customer_id", "=", g.id).orderBy("created_at").execute();
      const addresses = await trx.selectFrom("sales_customer_addresses").select(["id", "is_default"]).where("customer_id", "=", g.id).orderBy("created_at").execute();
      const notes = await trx.selectFrom("sales_customer_notes").select("id").where("customer_id", "=", g.id).execute();
      const orders = await trx.selectFrom("sales_orders").select("id").where("customer_id", "=", g.id).execute();
      receipt.dropped.push({ row, orders: orders.map((o) => o.id), contacts, addresses, notes: notes.map((n) => n.id) });
    }

    // One primary person and one default place of a kind: the kept customer's own stay so.
    const primary = await trx.selectFrom("sales_customer_contacts").select("id").where("customer_id", "=", keepId).where("is_primary", "=", true).executeTakeFirst();
    const leads = primary ? null : receipt.dropped.flatMap((d) => d.contacts).find((c) => c.is_primary)?.id ?? null;
    await trx.updateTable("sales_customer_contacts").set({ is_primary: false }).where("customer_id", "in", ids).execute();
    await trx.updateTable("sales_customer_contacts").set({ customer_id: keepId }).where("customer_id", "in", ids).execute();
    if (leads) await trx.updateTable("sales_customer_contacts").set({ is_primary: true }).where("id", "=", leads).execute();
    const defaults = await trx.selectFrom("sales_customer_addresses").select(["id", "kind", "customer_id"]).where("customer_id", "in", [keepId, ...ids]).where("is_default", "=", true).orderBy(sql`(customer_id = ${keepId}::uuid) desc`).orderBy("created_at").execute();
    const stays = new Map<string, string>();
    for (const d of defaults) if (!stays.has(d.kind)) stays.set(d.kind, d.id);
    await trx.updateTable("sales_customer_addresses").set({ is_default: false }).where("customer_id", "in", ids).execute();
    await trx.updateTable("sales_customer_addresses").set({ customer_id: keepId }).where("customer_id", "in", ids).execute();
    if (stays.size) await trx.updateTable("sales_customer_addresses").set({ is_default: true }).where("id", "in", [...stays.values()]).execute();
    await trx.updateTable("sales_customer_notes").set({ customer_id: keepId }).where("customer_id", "in", ids).execute();
    await sql`update sales_follow_up_deliveries set customer_id = ${keepId} where customer_id = any(${ids}::uuid[])`.execute(trx);
    const moved = await trx.updateTable("sales_orders").set({ customer_id: keepId, customer_name: kept.name }).where("customer_id", "in", ids).returning("id").execute();

    // check-then-insert: inOrder holds this customer's contacts and addresses for the whole transaction.
    if (extra.contacts.length) receipt.made.contacts = (await trx.insertInto("sales_customer_contacts").values(extra.contacts.map((c) => ({ customer_id: keepId, name: c.name, role: null, email: c.email, phone: c.phone, notes: null }))).returning("id").execute()).map((r) => r.id);
    // check-then-insert: under the same lock.
    if (extra.addresses.length) receipt.made.addresses = (await trx.insertInto("sales_customer_addresses").values(extra.addresses.map((address) => ({ customer_id: keepId, kind: "other" as const, label: null, address }))).returning("id").execute()).map((r) => r.id);
    for (const k of [...FILLS, "notes", "metadata"]) {
      const before = (kept as Record<string, unknown>)[k];
      if (json(before) !== json(now[k])) receipt.filled[k] = { before: before ?? null, after: now[k] };
    }
    if (Object.keys(receipt.filled).length) {
      await trx.updateTable("sales_customers").set({ ...(Object.fromEntries(Object.entries(receipt.filled).map(([k, v]) => [k, v.after])) as Updateable<SalesCustomersTable>), updated_at: new Date() }).where("id", "=", keepId).execute();
    }
    await trx.deleteFrom("sales_customers").where("id", "in", ids).execute();
    const merge = await trx.insertInto("sales_customer_merges").values({ instance: list.instance, kept_id: keepId, dropped_ids: ids, receipt: JSON.stringify(receipt), created_by: userId }).returning("id").executeTakeFirstOrThrow();
    await log({ orgId, userId, action: "customers_merged", ref: { module: "sales", entityType: "customer", entityId: keepId }, diff: { name: kept.name, merged: ids.length, orders: moved.length, merge_id: merge.id } });
    return {
      merge_id: merge.id, kept: { id: keepId, name: kept.name }, merged: ids.length, orders: moved.length,
      summary: `${countOf(ids.length, "copy")} of ${kept.name} merged into one customer, with ${countOf(moved.length, "order")}.${differs.size ? ` They did not agree on ${[...differs].join(", ")}: ${kept.name} keeps its own.` : ""}`,
    };
  });
}

/** The way back: the merged customers under their own ids, with the orders, people, places and notes that came from them. */
export async function undoMerge(db: Db, orgId: string, userId: string | null, keepId: string, mergeId: string): Promise<{ kept: { id: string; name: string }; restored: number }> {
  const asked = await db.selectFrom("sales_customer_merges").select("instance").where("id", "=", mergeId).where("kept_id", "=", keepId).executeTakeFirst();
  if (!asked) throw new CustomerRefused("That merge is not here.", 404, "not_found");
  return platform().activity.transaction(orgId, db, async (trx, log) => {
    await inOrder(trx, asked.instance, keepId);
    const merge = await trx.selectFrom("sales_customer_merges").selectAll().where("id", "=", mergeId).forUpdate().executeTakeFirstOrThrow();
    const kept = await trx.selectFrom("sales_customers").selectAll().where("id", "=", keepId).forUpdate().executeTakeFirst();
    if (merge.undone_at) throw new CustomerRefused("That merge was already taken back.", 409, "already_undone");
    if (!kept) throw new CustomerRefused("The customer they were merged into is not here any more, so there is nothing to take apart.", 409, "changed_since");
    const { dropped, filled, made } = merge.receipt;
    const is = kept as unknown as Record<string, unknown>;
    // jsonb keeps no key order, so metadata is compared key by key.
    const unchanged = (k: string, after: unknown) => k === "metadata"
      ? json(Object.entries((is[k] ?? {}) as object).sort()) === json(Object.entries((after ?? {}) as object).sort())
      : json(is[k]) === json(after);
    if (Object.entries(filled).some(([k, v]) => !unchanged(k, v.after))) throw new CustomerRefused(`${kept.name} was changed since they were merged, so they stay together. Add the other customer again if they are two.`, 409, "changed_since");

    for (const d of dropped) await trx.insertInto("sales_customers").values(d.row as unknown as Insertable<SalesCustomersTable>).execute();
    for (const d of dropped) {
      const id = d.row.id;
      if (d.orders.length) await trx.updateTable("sales_orders").set({ customer_id: id, customer_name: String(d.row.name) }).where("id", "in", d.orders).where("customer_id", "=", keepId).execute();
      for (const c of d.contacts) await trx.updateTable("sales_customer_contacts").set({ customer_id: id, is_primary: c.is_primary }).where("id", "=", c.id).where("customer_id", "=", keepId).execute();
      for (const a of d.addresses) await trx.updateTable("sales_customer_addresses").set({ customer_id: id, is_default: a.is_default }).where("id", "=", a.id).where("customer_id", "=", keepId).execute();
      if (d.notes.length) {
        await trx.updateTable("sales_customer_notes").set({ customer_id: id }).where("id", "in", d.notes).where("customer_id", "=", keepId).execute();
        await sql`update sales_follow_up_deliveries set customer_id = ${id} where note_id = any(${d.notes}::uuid[])`.execute(trx);
      }
    }
    // A row made to keep an email or address goes, unless somebody has worked on it since.
    if (made.contacts.length) await trx.deleteFrom("sales_customer_contacts").where("id", "in", made.contacts).where((e) => e("updated_at", "<=", e.ref("created_at"))).execute();
    if (made.addresses.length) await trx.deleteFrom("sales_customer_addresses").where("id", "in", made.addresses).where((e) => e("updated_at", "<=", e.ref("created_at"))).execute();
    if (Object.keys(filled).length) await trx.updateTable("sales_customers").set({ ...(Object.fromEntries(Object.entries(filled).map(([k, v]) => [k, v.before])) as Updateable<SalesCustomersTable>), updated_at: new Date() }).where("id", "=", keepId).execute();
    await trx.updateTable("sales_customer_merges").set({ undone_at: new Date() }).where("id", "=", mergeId).execute();
    await log({ orgId, userId, action: "customers_merge_undone", ref: { module: "sales", entityType: "customer", entityId: keepId }, diff: { name: kept.name, restored: dropped.length, merge_id: mergeId } });
    return { kept: { id: keepId, name: kept.name }, restored: dropped.length };
  });
}
