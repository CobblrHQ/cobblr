// Whose order is it, when the customer was typed? The one rule, behind the
// order route, sales:create-order and everything that goes through it.
//
//   - an id chosen from the list is that customer;
//   - an email on file is that customer;
//   - a name on file once is that customer: case, outer spaces and doubled
//     inner spaces do not make another one;
//   - a name on file twice or more is asked about, never picked;
//   - an email nobody has, with a name that is on file: with another email on
//     file it is another customer; with none on file it is asked about.
// An order from a connected store is not read by name: two buyers called John
// Smith are two people. "New" said outright skips the name.

import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { customerTellsApart, WHICH_CUSTOMER, type CustomerChoice } from "@cobblr/platform-contract/customer-choice";
import { countOf } from "@cobblr/platform-contract/plural";
import type { SalesDB } from "./db.js";

type Db = Kysely<SalesDB>;
export interface CustomerSaid { id?: string; name?: string; email?: string; phone?: string; address?: string; new?: boolean }
export type CustomerFound =
  | { found: { id: string; name: string } }
  /** On file under that name, and not for us to choose between. */
  | { ask: { name: string; email: string | null; ids: string[] } }
  | { gone: true }
  | { found: null };
export interface CustomerQuestion { ok: false; code: typeof WHICH_CUSTOMER; error: string; choices: CustomerChoice[] }

/** A name as two customers of it are compared: the database does it, for the stored and the typed one alike. */
export const sameName = (name: unknown) => sql<string>`lower(btrim(regexp_replace(${name}, '\\s+', ' ', 'g')))`;
const storedName = sameName(sql.ref("name"));

/** The customer a merged-away one was folded into, for a record that still names the old id. */
export async function mergedInto(db: Db, id: string): Promise<string | null> {
  let at = id;
  // A kept one can itself be merged later; a circle cannot be made, and is not followed.
  for (let step = 0; step < 10; step++) {
    const next = await db.selectFrom("sales_customer_merges").select("kept_id").where("undone_at", "is", null).where(sql<boolean>`dropped_ids @> array[${at}::uuid]`).orderBy("created_at", "desc").executeTakeFirst();
    if (!next) break;
    at = next.kept_id;
  }
  return at === id ? null : at;
}

/** Ask inside the transaction that writes the order, under the lock every new order of this list takes. */
export async function findCustomer(trx: Db, instance: string, said: CustomerSaid | undefined, byName: boolean): Promise<CustomerFound> {
  if (!said) return { found: null };
  const here = () => trx.selectFrom("sales_customers").select(["id", "name", "email"]).where("instance", "=", instance);
  if (said.id) {
    const chosen = await here().where("id", "=", said.id).executeTakeFirst();
    if (chosen) return { found: chosen };
    const into = await mergedInto(trx, said.id);
    const kept = into && await here().where("id", "=", into).executeTakeFirst();
    return kept ? { found: kept } : { gone: true };
  }
  if (said.email) {
    const known = await here().where(sql<string>`lower(email)`, "=", said.email.trim().toLowerCase()).executeTakeFirst();
    if (known) return { found: known };
  }
  if (!byName || said.new || !said.name?.trim()) return { found: null };
  const same = await here().where(storedName, "=", sameName(sql.val(said.name))).orderBy("created_at").orderBy("id").execute();
  // Somebody with an address of their own is not whoever gave this one.
  const could = said.email ? same.filter((c) => !c.email?.trim()) : same;
  if (!could.length) return { found: null };
  if (could.length === 1 && !said.email) return { found: could[0]! };
  return { ask: { name: could[0]!.name.trim(), email: said.email ?? null, ids: could.map((c) => c.id) } };
}

/** Most customers one sentence names; the rest are counted, and all are in `choices`. */
const NAMED = 5;

/** Customers as somebody choosing between them reads them, oldest first. */
export async function customersToChoose(db: Db, ids: string[]): Promise<CustomerChoice[]> {
  if (!ids.length) return [];
  const hidden = await platform().recordAccess.unreadableFields();
  const rows = await db.selectFrom("sales_customers as c").where("c.id", "in", ids).orderBy("c.created_at").orderBy("c.id")
    .select(["c.id", "c.name", "c.email", "c.phone"]).execute();
  const orders = await db.selectFrom("sales_orders").distinctOn("customer_id").select(["customer_id", "order_number", sql<string | null>`order_date::text`.as("day")])
    .where("customer_id", "in", ids).orderBy("customer_id").orderBy(sql`order_date desc nulls last`).orderBy("created_at", "desc").execute();
  return rows.map((c): CustomerChoice => {
    const last = orders.find((o) => o.customer_id === c.id);
    return {
      id: c.id, name: c.name,
      email: hidden.has("email") ? null : c.email, phone: hidden.has("phone") ? null : c.phone,
      last_order: last ? last.order_number ?? "without a number" : null, last_order_on: last?.day ?? null,
    };
  });
}

/** The question itself, with what tells them apart. Asked after the transaction: it reads who may see what. */
export async function whichCustomer(db: Db, ask: { name: string; email: string | null; ids: string[] }): Promise<CustomerQuestion> {
  const choices = await customersToChoose(db, ask.ids);
  const told = choices.slice(0, NAMED).map(customerTellsApart);
  const more = choices.length - told.length;
  const error = choices.length === 1
    ? `${ask.name} is on file (${told[0]}), and ${ask.email} is not. Choose them if this is the same customer, or say it is a new one.`
    : `${countOf(choices.length, "customer")} are called ${ask.name}: ${told.map((t, i) => `(${i + 1}) ${t}`).join("; ")}${more > 0 ? `; and ${more} more` : ""}. Choose one, or say it is a new customer.`;
  return { ok: false, code: WHICH_CUSTOMER, error, choices };
}
