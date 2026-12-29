// Tenant databases that no workspace row points at: what a delete that dropped
// nothing but lost its pointer would leave (DATA-17), carrying a person's data
// in the server and every nightly dump. Read-only: counts and names, never drops.
// A database made a moment ago whose workspace row is not yet written reads as
// one for that moment, so a count that stays above zero is the alarm.
import { sql } from "kysely";
import { meta } from "../db/meta.js";

export async function orphanTenantDatabases(limit = 20): Promise<{ count: number; names: string[] }> {
  const { rows } = await sql<{ datname: string }>`
    select d.datname from pg_database d
    where d.datname like 'tenant\_%'
      and not exists (select 1 from orgs o where o.db_name = d.datname)
    order by d.datname`.execute(meta);
  return { count: rows.length, names: rows.slice(0, limit).map((r) => r.datname) };
}
