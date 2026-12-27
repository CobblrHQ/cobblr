import { sql, type Kysely } from "kysely";

/** Which of a set of tables actually exist here. Modules are OPT-IN, so a
 *  workspace that never enabled `labels` has no `labels_codes`, and rewriting
 *  it fails the whole move with `relation "labels_codes" does not exist`. That
 *  is not hypothetical: the integration test missed it because its workspace
 *  enables every module, and the first run against a REAL workspace (inventory
 *  only) hit it immediately. One cheap lookup per database beats a per-table
 *  guard, and keeps the affected-row counts. */
export async function existingTables(db: Kysely<never>, names: string[]): Promise<Set<string>> {
  const rows = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
     where table_schema = 'public' and table_name in (${sql.join(names.map((n) => sql`${n}`))})
  `.execute(db);
  return new Set(rows.rows.map((r) => r.table_name));
}
