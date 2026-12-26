// What a saved view carries when it leaves a workspace in a blueprint or a
// bundle, how it arrives, and what a bundle's removal keeps so that its Undo
// brings the same views back.

import { sql, type Kysely } from "kysely";
import { z } from "zod";
import { ORG_ROLES } from "@cobblr/platform-contract/org-roles";

const Schedule = z.object({
  every: z.enum(["day", "week", "month"]),
  on_day: z.number().int().min(0).max(31).nullable().default(null),
  hour: z.number().int().min(0).max(23).default(8),
  time_zone: z.string().max(64).default("UTC").refine((zone) => {
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
  }, "Choose a valid time zone."),
}).refine((s) => s.on_day === null || (s.every === "week" ? s.on_day <= 6 : s.every === "month" ? s.on_day >= 1 : false), "Choose a date that fits this schedule.");

/** The manifest keys beyond a view's own settings. Both manifests spread them
 *  into their saved-view entry. A role is any string here: one this server does
 *  not have is dealt with on arrival, never refused. */
export const carriedViewShape = {
  shared_roles: z.array(z.string().max(60)).max(30).optional(),
  schedule: Schedule.optional(),
};
export type Carried = { shared_roles?: string[]; schedule?: z.infer<typeof Schedule> };

/** The settings of these views that travel with them. A schedule travels
 *  without the person it was for: a shared file names nobody. */
export async function carriedSettings(db: Kysely<unknown>, views: Array<{ id: string; shared_roles?: string[] | null }>): Promise<Map<string, Carried>> {
  const out = new Map<string, Carried>(views.map((v) => [v.id, v.shared_roles ? { shared_roles: v.shared_roles } : {}]));
  if (!views.length) return out;
  const { rows } = await sql<{ view_id: string; every: "day" | "week" | "month"; on_day: number | null; hour: number; time_zone: string }>`
    select distinct on (view_id) view_id, every, on_day, hour, time_zone from core_views_sends
     where view_id in (${sql.join(views.map((v) => v.id))}) order by view_id, created_at, id`.execute(db);
  for (const { view_id, ...schedule } of rows) out.get(view_id)!.schedule = schedule;
  return out;
}

/** A role this workspace does not have leaves the view for owners and admins
 *  alone (an empty list), rather than for the roles that happen to match. */
export function arrivingRoles(roles: string[] | undefined): { shared_roles: string[] | null; closed: boolean } {
  if (!roles) return { shared_roles: null, closed: false };
  const known = roles.every((r) => (ORG_ROLES as readonly string[]).includes(r));
  return { shared_roles: known ? roles : [], closed: !known };
}

/** A schedule arrives switched off, for whoever brought the view in: the people
 *  it was for may not belong here. */
export async function addArrivedSchedule(db: Kysely<unknown>, viewId: string, userId: string, s: z.infer<typeof Schedule>): Promise<void> {
  await sql`insert into core_views_sends (view_id, user_id, every, on_day, hour, time_zone, next_at, off)
    values (${viewId}, ${userId}, ${s.every}, ${s.on_day}, ${s.hour}, ${s.time_zone}, now(), true)
    on conflict (view_id, user_id) do nothing`.execute(db);
}

async function childTables(db: Kysely<unknown>): Promise<Array<{ child: string; col: string }>> {
  const { rows } = await sql<{ child: string; col: string }>`
    select c.relname as child, a.attname as col from pg_constraint k
      join pg_class c on c.oid = k.conrelid
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
     where k.contype = 'f' and k.confrelid = 'core_views_views'::regclass`.execute(db);
  return rows;
}

/** Before a removal deletes a bundle's views: keep each one, with every row
 *  hanging off it, against the snapshot that would undo the removal. */
export async function keepRemovedViews(db: Kysely<unknown>, bundleId: string, removal: string | null): Promise<void> {
  const { rows: views } = await sql<{ id: string; view: unknown }>`select v.id, to_jsonb(v) as view from core_views_views v where v.bundle_id = ${bundleId} for update`.execute(db);
  if (!views.length) return;
  const tables = await childTables(db);
  for (const { id, view } of views) {
    const children: Record<string, unknown> = {};
    for (const { child, col } of tables) {
      const kept = await sql<{ rows: unknown }>`select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) as rows from ${sql.table(child)} x where ${sql.ref(`x.${col}`)} = ${id}`.execute(db);
      children[child] = kept.rows[0]!.rows;
    }
    await sql`insert into core_views_removed (view_id, view, children, removal) values (${id}, ${JSON.stringify(view)}::jsonb, ${JSON.stringify(children)}::jsonb, ${removal})
      on conflict (view_id) do update set view = excluded.view, children = excluded.children, removal = excluded.removal, removed_at = now()`.execute(db);
  }
}

/** Put a removal's views back as they were. Returns the ids of the bundle rows
 *  they belonged to, so the apply that follows updates them in place. */
export async function bringBackRemovedViews(db: Kysely<unknown>, removal: string): Promise<string[]> {
  const { rows } = await sql<{ view_id: string; view: { bundle_id: string }; children: Record<string, unknown[]> }>`
    select view_id, view, children from core_views_removed where removal = ${removal} for update`.execute(db);
  const tables = rows.length ? await childTables(db) : [];
  for (const { view_id, view, children } of rows) {
    // A default chosen since then stays the default.
    const restored = await sql<{ id: string }>`insert into core_views_views
      select r.* from jsonb_populate_record(null::core_views_views, ${JSON.stringify(view)}::jsonb
        || case when exists (select 1 from core_views_views o, jsonb_populate_record(null::core_views_views, ${JSON.stringify(view)}::jsonb) w
             where o.is_default and w.is_default and o.entity_kind = w.entity_kind and o.owner_user_id is not distinct from w.owner_user_id)
           then '{"is_default": false}'::jsonb else '{}'::jsonb end) r
      on conflict (id) do nothing returning id`.execute(db);
    if (!restored.rows.length) continue;
    for (const { child } of tables) {
      await sql`insert into ${sql.table(child)} select * from jsonb_populate_recordset(null::${sql.table(child)}, ${JSON.stringify(children[child] ?? [])}::jsonb) on conflict do nothing`.execute(db);
    }
    await sql`delete from core_views_removed where view_id = ${view_id}`.execute(db);
  }
  return [...new Set(rows.map((r) => r.view.bundle_id))];
}
