// Removing a saved view so that its Undo can put back everything it carried.
// The delete keeps its own copy of the row and of every row hanging off it
// (found from the foreign keys, so a new column or table is carried without a
// change here). The Undo reads that copy and takes nothing else from its caller.

import { sql, type Kysely } from "kysely";
import { roleSatisfies, type OrgRoleName } from "@cobblr/platform-contract/org-roles";
import type { CoreViewsDB } from "./db.js";
import type { ViewRow } from "./api/view-lookup.js";
import type { ViewReader } from "./visibility.js";

async function childTables(trx: Kysely<CoreViewsDB>): Promise<Array<{ child: string; col: string }>> {
  const { rows } = await sql<{ child: string; col: string }>`
    select c.relname as child, a.attname as col from pg_constraint k
      join pg_class c on c.oid = k.conrelid
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
     where k.contype = 'f' and k.confrelid = 'core_views_views'::regclass`.execute(trx);
  return rows;
}

export async function removeView(db: Kysely<CoreViewsDB>, viewId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const found = await sql<{ view: unknown }>`select to_jsonb(v) as view from core_views_views v where v.id = ${viewId} for update`.execute(trx);
    const view = found.rows[0]?.view;
    if (!view) return;
    const children: Record<string, unknown> = {};
    for (const { child, col } of await childTables(trx)) {
      const kept = await sql<{ rows: unknown }>`select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) as rows from ${sql.table(child)} x where ${sql.ref(`x.${col}`)} = ${viewId}`.execute(trx);
      children[child] = kept.rows[0]!.rows;
    }
    await sql`insert into core_views_removed (view_id, view, children) values (${viewId}, ${JSON.stringify(view)}::jsonb, ${JSON.stringify(children)}::jsonb)
      on conflict (view_id) do update set view = excluded.view, children = excluded.children, removal = null, removed_at = now()`.execute(trx);
    await trx.deleteFrom("core_views_views").where("id", "=", viewId).execute();
  });
}

export type PutBack = { outcome: "back" | "back-closed"; id: string; name: string } | { outcome: "there" } | { outcome: "not-theirs" };

function wasFor(view: { owner_user_id?: string | null; shared_roles?: string[] | null }, reader: ViewReader): boolean {
  if (view.owner_user_id) return view.owner_user_id === reader.userId;
  if (!view.shared_roles) return true;
  const role = reader.role ?? "guest";
  // role-gate: exact: sharing selects an audience, not a minimum privilege; owners and admins are included below.
  return view.shared_roles.includes(role) || (!!reader.role && roleSatisfies(reader.role as OrgRoleName, ["owner", "admin"]));
}

export async function putViewBack(db: Kysely<CoreViewsDB>, v: Partial<ViewRow> & { id: string }, reader: ViewReader): Promise<PutBack> {
  return db.transaction().execute(async (trx): Promise<PutBack> => {
    const found = await sql<{ view: ViewRow; children: Record<string, unknown[]> }>`select view, children from core_views_removed where view_id = ${v.id} for update`.execute(trx);
    const copy = found.rows[0];
    if (copy) {
      if (!wasFor(copy.view, reader)) return { outcome: "not-theirs" };
      const made = await sql<{ id: string; name: string }>`insert into core_views_views
          select * from jsonb_populate_record(null::core_views_views, ${JSON.stringify(copy.view)}::jsonb
            || case when exists (select 1 from core_views_views o where o.is_default and ${copy.view.is_default}
              and o.entity_kind = ${copy.view.entity_kind} and o.owner_user_id is not distinct from ${copy.view.owner_user_id})
              then '{"is_default": false}'::jsonb else '{}'::jsonb end)
          on conflict (id) do nothing returning id, name`.execute(trx);
      if (!made.rows[0]) return { outcome: "there" };
      for (const { child } of await childTables(trx)) {
        await sql`insert into ${sql.table(child)} select * from jsonb_populate_recordset(null::${sql.table(child)}, ${JSON.stringify(copy.children[child] ?? [])}::jsonb) on conflict do nothing`.execute(trx);
      }
      await sql`delete from core_views_removed where view_id = ${v.id}`.execute(trx);
      return { outcome: "back", ...made.rows[0] };
    }
    // No copy: what the view carried cannot be known, so a shared one comes
    // back for the fewest people rather than the most.
    const closed = !v.owner_user_id;
    const row = await trx
      .insertInto("core_views_views")
      .values({
        id: v.id,
        entity_kind: v.entity_kind!,
        name: v.name!,
        view_type: v.view_type!,
        config: (v.config ?? {}) as never,
        is_default: !!v.is_default,
        pinned: !!v.pinned,
        owner_user_id: v.owner_user_id ?? null,
        bundle_id: v.bundle_id ?? null,
        source_module: v.source_module ?? null,
        shared_roles: closed ? [] : null,
      } as never)
      .onConflict((oc) => oc.column("id").doNothing())
      .returning(["id", "name"])
      .executeTakeFirst();
    return row ? { outcome: closed ? "back-closed" : "back", ...row } : { outcome: "there" };
  });
}
