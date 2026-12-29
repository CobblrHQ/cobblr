// A deletion participant runs before EVERY captured delete in a workspace,
// whatever that workspace has: a module switched off before one of its
// migrations has the old tables and never gets the new ones, and one read of a
// missing table refuses every delete there. So a participant asks for the
// workspace database by the table it is about to touch, and gets null without it.

import { sql, type Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract/platform-runtime";

export async function dbIfTable<DB>(orgId: string, table: keyof DB & string): Promise<Kysely<DB> | null> {
  const db = (await platform().tenants.getDb(orgId)) as Kysely<DB>;
  const there = (await sql<{ t: string | null }>`select to_regclass(${table})::text as t`.execute(db)).rows[0]?.t;
  return there ? db : null;
}
