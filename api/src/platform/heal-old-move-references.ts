// DONE WHEN: no provably misplaced pre-fix record_kind references remain on every release surface.
// BORN WITH: SATELLITE_TABLES rewrites record_kind references during moves.
import { sql, type Kysely } from "kysely";
import { registerHealPass } from "@cobblr/platform-contract/heal-pass";
import { meta } from "../db/meta.js";
import { baseKindOf } from "./entities.js";
import { existingTables } from "./existing-tables.js";
import { getMover } from "./move-records.js";

export const OLD_MOVE_REFS = [
  { table: "core_documents_records", made: "updated_at", meta: false },
  { table: "core_documents_suggestions", made: "found_at", meta: false },
  { table: "core_documents_linked", made: "linked_at", meta: false },
  { table: "digifab_bench_readings", made: "created_at", meta: false },
  { table: "external_message_log", made: "created_at", meta: true },
  { table: "vault_files", made: "created_at", meta: true },
] as const;

export async function healOldMoveReferences(tenant: Kysely<never>, orgId: string, since: Date, ref: typeof OLD_MOVE_REFS[number]): Promise<number> {
  const store = ref.meta ? meta as unknown as Kysely<never> : tenant;
  const enabled = new Set((await meta.selectFrom("org_modules").select("module_name").where("org_id", "=", orgId).execute()).map((r) => r.module_name));
  // A workspace without the part that keeps this table has nothing to mend.
  if (!(await existingTables(store, [ref.table])).has(ref.table)) return 0;
  let cursor: { kind: string; id: string } | undefined;
  let healed = 0;
  for (;;) {
    const rows = await sql<{ kind: string; id: string }>`select distinct record_kind as kind, record_id::text as id
      from ${sql.table(ref.table)} where ${sql.ref(ref.made)} < ${since}
      and record_kind is not null and record_id is not null
      ${ref.meta ? sql`and org_id = ${orgId}::uuid` : sql``}
      ${cursor ? sql`and (record_kind, record_id::text) > (${cursor.kind}, ${cursor.id})` : sql``}
      order by kind, id limit 25`.execute(store);
    if (!rows.rows.length) break;
    for (const row of rows.rows) {
      cursor = row;
      const base = await baseKindOf(orgId, row.kind);
      const owner = base.split(":")[0]!;
      if (!enabled.has(owner)) continue;
      // These are the only movers whose persisted identity/instance schema we know.
      const table = base === "inventory:part" ? "inventory_parts" : base === "assets:asset" ? "assets_assets" : null;
      const mover = getMover(owner);
      if (!table || !mover) continue;
      healed += await tenant.transaction().execute(async (trx) => {
        const record = await sql<{ instance: string }>`select instance from ${sql.table(table)} where id::text = ${row.id} for update`.execute(trx);
        if (record.rows.length !== 1) return 0;
        const kind = mover.kindFor(record.rows[0]!.instance);
        if (kind === row.kind || await baseKindOf(orgId, kind) !== base) return 0;
        // Hold the record lock through the meta write too, so a move cannot race this proof.
        const mend = async (db: Kysely<never>) => {
          const out = await sql`update ${sql.table(ref.table)} set record_kind = ${kind}
            where ctid in (select ctid from ${sql.table(ref.table)} where record_kind = ${row.kind} and record_id::text = ${row.id}
              and ${sql.ref(ref.made)} < ${since} ${ref.meta ? sql`and org_id = ${orgId}::uuid` : sql``} limit 25 for update)
            returning record_id`.execute(db);
          return out.rows.length;
        };
        return ref.meta ? store.transaction().execute(mend) : mend(trx);
      });
    }
  }
  if (healed) console.info(`[move heal] mended ${healed} references in ${ref.table}`);
  return healed;
}

export function registerOldMoveReferencesHeal(): void {
  // SAYS-WHY: a person moved the record and that move is in its history; this only brings its links to the same place.
  for (const ref of OLD_MOVE_REFS) registerHealPass({
    shim: "api/src/platform/heal-old-move-references.ts",
    name: `platform.heal-old-move-${ref.table.replaceAll("_", "-")}`, since: "2026-12-26T03:53:19Z",
    visit: ({ db, orgId, since }) => healOldMoveReferences(db as Kysely<never>, orgId, since, ref),
  });
}
