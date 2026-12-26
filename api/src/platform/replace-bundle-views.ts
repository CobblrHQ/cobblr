// The saved views a bundle brings, written over the ones its previous version
// put here, under the same ids, so a pin, an app page or a wire narrowed to a
// view keeps pointing at it. A row that stays is updated where it is, never
// removed and written again: every other column and every row hanging off it
// stays with it.

import { sql, type Generated, type Kysely } from "kysely";
import { mergeBundleView, viewEdits, type BundleViewState } from "./bundle-view-merge.js";
import { addArrivedSchedule, arrivingRoles, type Carried } from "./view-transfer.js";

interface Row {
  id: Generated<string>;
  entity_kind: string;
  name: string;
  view_type: string;
  config: unknown;
  is_default: boolean;
  pinned: boolean;
  owner_user_id: string | null;
  bundle_id: string | null;
  source_module: string | null;
  bundle_key: string | null;
  bundle_base: BundleViewState | null;
  shared_roles?: string[] | null;
  updated_at: Generated<Date>;
}

export interface WrittenView {
  id: string;
  name: string;
  entity_kind: string;
  /** Arrived for owners and admins only: it names a role not found here. */
  closed?: boolean;
}

export const viewKey = (entityKind: string, key: string) => `${entityKind}\u0000${key}`;

export function stateOf(r: { name: string; view_type: string; config: unknown; is_default: boolean; pinned: boolean }): BundleViewState {
  return { name: r.name, view_type: r.view_type, config: (r.config ?? {}) as Record<string, unknown>, is_default: r.is_default, pinned: r.pinned };
}

/** The ids among these that have rows of their own in any table hanging off a
 *  view, read from the database so a new such table counts without a change here. */
async function withRowsOfTheirOwn(trx: Kysely<unknown>, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  if (!ids.length) return found;
  const { rows: children } = await sql<{ child: string; col: string }>`
    select c.relname as child, a.attname as col from pg_constraint k
      join pg_class c on c.oid = k.conrelid
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
     where k.contype = 'f' and k.confrelid = 'core_views_views'::regclass`.execute(trx);
  for (const { child, col } of children) {
    const { rows } = await sql<{ id: string }>`select distinct ${sql.ref(col)} as id from ${sql.table(child)} where ${sql.ref(col)} in (${sql.join(ids)})`.execute(trx);
    for (const r of rows) found.add(r.id);
  }
  return found;
}

export async function replaceBundleViews(
  trx: Kysely<unknown>,
  input: {
    oldBundleIds: string[];
    bundleId: string;
    views: Array<BundleViewState & Carried & { entity_kind: string }>;
    takeViews: ReadonlySet<string>;
    /** Who is installing: a schedule that comes with a new view is theirs. */
    userId: string | null;
  },
): Promise<WrittenView[]> {
  const db = trx as Kysely<{ core_views_views: Row }>;
  const prior = input.oldBundleIds.length
    ? await db.selectFrom("core_views_views").selectAll().where("bundle_id", "in", input.oldBundleIds).forUpdate().execute()
    : [];
  const priorByKey = new Map(prior.map((r) => [viewKey(r.entity_kind, r.bundle_key ?? r.name), r]));
  // Cleared first, so a default moving from one view to another never meets itself.
  if (prior.length) await db.updateTable("core_views_views").set({ is_default: false }).where("bundle_id", "in", input.oldBundleIds).execute();

  // A view this version no longer ships goes, unless a person had set
  // something on it: then it stays, as their own view, with the same id.
  const staying = new Set<string>();
  for (const v of input.views) {
    const was = priorByKey.get(viewKey(v.entity_kind, v.name));
    if (was) staying.add(was.id);
  }
  const dropped = prior.filter((r) => !staying.has(r.id));
  const owned = await withRowsOfTheirOwn(trx, dropped.map((r) => r.id));
  const theirs = dropped.filter((r) => owned.has(r.id) || r.shared_roles != null || (r.bundle_base && viewEdits(stateOf(r), r.bundle_base).length > 0));
  const gone = dropped.filter((r) => !theirs.includes(r)).map((r) => r.id);
  if (gone.length) await db.deleteFrom("core_views_views").where("id", "in", gone).execute();

  const written: WrittenView[] = [];
  for (const v of input.views) {
    const key = viewKey(v.entity_kind, v.name);
    const was = priorByKey.get(key);
    priorByKey.delete(key);
    const incoming: BundleViewState = { name: v.name, view_type: v.view_type, config: v.config, is_default: v.is_default, pinned: v.pinned };
    let state = incoming;
    if (was?.bundle_base) state = mergeBundleView(stateOf(was), was.bundle_base, incoming, input.takeViews.has(key) ? new Set(["*"]) : new Set()).next;
    const values = {
      entity_kind: v.entity_kind,
      name: state.name,
      view_type: state.view_type,
      config: sql`${JSON.stringify(state.config)}::jsonb`,
      is_default: state.is_default,
      pinned: state.pinned,
      bundle_id: input.bundleId,
      bundle_key: v.name,
      bundle_base: sql<BundleViewState>`${JSON.stringify(incoming)}::jsonb`,
      source_module: null,
    };
    // What a view carries in applies when it arrives. One already here keeps
    // what the person set on it.
    const arriving = arrivingRoles(v.shared_roles);
    const row: WrittenView | undefined = was
      ? await db.updateTable("core_views_views").set({ ...values, updated_at: sql<Date>`now()` }).where("id", "=", was.id).returning(["id", "name", "entity_kind"]).executeTakeFirst()
      // check-then-insert: bundle apply holds the workspace advisory lock through this transaction.
      : await db.insertInto("core_views_views").values({ ...values, owner_user_id: null, shared_roles: arriving.shared_roles }).returning(["id", "name", "entity_kind"]).executeTakeFirst();
    if (row && !was && v.schedule && input.userId) await addArrivedSchedule(trx, row.id, input.userId, v.schedule);
    if (row && !was && arriving.closed) row.closed = true;
    if (row) written.push(row);
  }

  for (const r of theirs) {
    // Still their default only where the new version has not named another.
    await sql`update core_views_views v set bundle_id = null, bundle_key = null, bundle_base = null, source_module = null, updated_at = now(),
        is_default = ${r.is_default} and not exists (select 1 from core_views_views o
          where o.id <> v.id and o.is_default and o.entity_kind = v.entity_kind and o.owner_user_id is not distinct from v.owner_user_id)
      where v.id = ${r.id}`.execute(trx);
  }
  return written;
}
