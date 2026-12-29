// What FIPS mode cannot read, checked once at boot so it is said before a
// person meets it.

import { sql } from "kysely";
import { meta } from "../db/meta.js";

/** Platform columns sealed with the instance key. */
const SEALED_COLUMNS = [
  ["orgs", "db_credentials_encrypted"],
  ["oidc_providers", "client_secret_enc"],
  ["push_vapid_keys", "private_key_enc"],
] as const;

/** Refuses when something the api needs is still sealed in the format whose key
 *  FIPS mode cannot derive; says how many accounts must reset their password. */
export async function assertFipsReady(): Promise<void> {
  for (const [table, column] of SEALED_COLUMNS) {
    const found = await sql<{ n: string }>`select count(*) as n from information_schema.columns where table_schema = 'public' and table_name = ${table} and column_name = ${column}`.execute(meta);
    if (!Number(found.rows[0]?.n)) continue;
    const old = await sql<{ n: string }>`select count(*) as n from ${sql.table(table)} where ${sql.ref(column)} is not null and ${sql.ref(column)} <> '' and ${sql.ref(column)} not like 'v2.%'`.execute(meta);
    if (Number(old.rows[0]?.n)) {
      throw new Error(`${old.rows[0]!.n} value(s) in ${table}.${column} are in the older sealed format, which FIPS mode cannot open. Set COBBLR_FIPS_MODE=false, run the reseal (docs/operations/FIPS.md, "Turning it on"), then turn it on again.`);
    }
  }
  const bcrypt = await sql<{ n: string }>`select count(*) as n from users where password_hash like '$2%'`.execute(meta);
  if (Number(bcrypt.rows[0]?.n)) console.warn(`[fips] ${bcrypt.rows[0]!.n} account(s) still have a bcrypt password, which cannot be checked in FIPS mode: they must reset it`);
}
