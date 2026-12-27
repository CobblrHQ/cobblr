import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";
// The stored side of per-role field and screen wording (role-layout.ts). Read
// only by the screens (`?for=me`); the API, the assistant and modules read the
// workspace's own names, and no permission looks here.
import { SCREEN_NAME, mergeRoleLayouts, patchRoleLayout, roleKeysFor, type RoleLayout, type RoleLayoutRow } from "@cobblr/platform-contract/role-layout";
import { meta } from "../db/meta.js";

export class RoleLayoutRefusal extends Error {}

export async function listRoleLayouts(orgId: string, entityKind?: string): Promise<RoleLayoutRow[]> {
  let q = meta.selectFrom("role_field_layouts").select(["role_key", "entity_kind", "name", "layout"]).where("org_id", "=", orgId);
  if (entityKind) q = q.where("entity_kind", "=", entityKind);
  return q.orderBy("role_key").orderBy("entity_kind").orderBy("name").execute();
}

/** What applies to this person, one merged layout per `kind name`. */
export async function roleLayoutsFor(orgId: string, userId: string, role: string, entityKind?: string): Promise<Map<string, RoleLayout>> {
  const rows = await listRoleLayouts(orgId, entityKind);
  if (!rows.length) return new Map();
  const custom = await meta
    .selectFrom("workspace_role_assignments as a")
    .innerJoin("workspace_roles as r", "r.id", "a.role_id")
    .select("r.id")
    .where("a.org_id", "=", orgId)
    .where("a.user_id", "=", userId)
    .orderBy("r.name")
    .execute();
  return mergeRoleLayouts(rows, roleKeysFor(role, custom.map((c) => c.id)));
}

/** Puts a patch over what is stored (null clears a property) and answers what
 *  was there before, for the way back. A layout that says nothing is removed. */
export async function writeRoleLayout(
  orgId: string,
  userId: string | null,
  at: { role_key: string; entity_kind: string; name: string },
  patch: Parameters<typeof patchRoleLayout>[1] | null,
  expected?: RoleLayout,
  replace = false,
): Promise<{ before: RoleLayout; after: RoleLayout }> {
  return meta.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`${orgId}:role:${at.role_key}:${at.entity_kind}:${at.name}`}, 0))`.execute(trx);
    const row = await trx.selectFrom("role_field_layouts").select("layout").where("org_id", "=", orgId).where("role_key", "=", at.role_key).where("entity_kind", "=", at.entity_kind).where("name", "=", at.name).executeTakeFirst();
    const before = row?.layout ?? {};
    if (expected !== undefined && !isDeepStrictEqual(before, expected)) throw new RoleLayoutRefusal("This setting changed since that action. Review it before undoing.");
    const after = patch === null ? {} : patchRoleLayout(replace ? {} : before, patch);
    if (!Object.keys(after).length) {
      await trx
        .deleteFrom("role_field_layouts")
        .where("org_id", "=", orgId)
        .where("role_key", "=", at.role_key)
        .where("entity_kind", "=", at.entity_kind)
        .where("name", "=", at.name)
        .execute();
    } else {
      const layout = JSON.stringify(after);
      await trx
        .insertInto("role_field_layouts")
        .values({ org_id: orgId, ...at, layout, updated_by: userId })
        .onConflict((c) => c.columns(["org_id", "role_key", "entity_kind", "name"]).doUpdateSet({ layout, updated_by: userId, updated_at: new Date() }))
        .execute();
    }
    return { before, after };
  });
}

export interface ScreenItem {
  id?: string;
  target_kind: string;
  target_id: string;
  display_label: string | null;
  display_label_plural: string | null;
  hidden: boolean;
}

/** A person's screen names over the workspace's. A screen nobody renamed for
 *  the workspace gets a row of its own so the menu can read it the same way. */
export function applyScreenLayouts<T extends ScreenItem>(items: readonly T[], layouts: ReadonlyMap<string, RoleLayout>): Array<T | ScreenItem> {
  const out: Array<T | ScreenItem> = [...items];
  for (const [at, layout] of layouts) {
    const space = at.lastIndexOf(" ");
    if (at.slice(space + 1) !== SCREEN_NAME) continue;
    const target = at.slice(0, space);
    const colon = target.indexOf(":");
    const target_kind = target.slice(0, colon);
    const target_id = target.slice(colon + 1);
    const i = out.findIndex((o) => o.target_kind === target_kind && o.target_id === target_id);
    const base: ScreenItem = i >= 0 ? out[i]! : { id: `role:${target}`, target_kind, target_id, display_label: null, display_label_plural: null, hidden: false, icon: null, nav_order: null, config: {} } as ScreenItem;
    const next = {
      ...base,
      ...(layout.label ? { display_label: layout.label, display_label_plural: layout.label } : {}),
      ...(layout.hidden !== undefined ? { hidden: layout.hidden } : {}),
    };
    if (i >= 0) out[i] = next;
    else out.push(next);
  }
  return out;
}
