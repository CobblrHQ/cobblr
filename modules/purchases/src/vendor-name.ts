import { sql, type Kysely } from "kysely";
import type { PurchasesDB } from "./db.js";

/** The vendor a name stands for in one collection: the name as written first,
 *  then the same name with its case and edge spaces ignored. An order that says
 *  "filastruder" belongs to the vendor already kept as "Filastruder"; reading
 *  it as a new shop split one supplier's spend across two records. */
export async function vendorNamed(db: Kysely<PurchasesDB>, instance: string, name: string): Promise<{ id: string; name: string } | null> {
  const wanted = name.trim();
  if (!wanted) return null;
  const exact = await db.selectFrom("purchases_vendors").select(["id", "name"]).where("instance", "=", instance).where("name", "=", wanted).limit(1).executeTakeFirst();
  if (exact) return exact;
  return (
    (await db
      .selectFrom("purchases_vendors")
      .select(["id", "name"])
      .where("instance", "=", instance)
      .where(sql<boolean>`lower(trim(name)) = ${wanted.toLowerCase()}`)
      .orderBy("created_at")
      .limit(1)
      .executeTakeFirst()) ?? null
  );
}

/** The vendor for a name, made when none is kept, so an order that names a
 *  shop is always linked to one. `created` says this call made it. */
export async function vendorFound(db: Kysely<PurchasesDB>, instance: string, name: string): Promise<{ id: string; name: string; created: boolean } | null> {
  const wanted = name.trim();
  if (!wanted) return null;
  const found = await vendorNamed(db, instance, wanted);
  if (found) return { ...found, created: false };
  // check-then-insert: no unique key on a vendor's name; a race makes a second record of one shop, and the oldest answers every later lookup
  const made = await db.insertInto("purchases_vendors").values({ name: wanted.slice(0, 200), website: null, account_number: null, contact: null, lead_time_days: null, notes: null, instance }).returning(["id", "name"]).executeTakeFirstOrThrow();
  return { ...made, created: true };
}
