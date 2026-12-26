// Who may open a saved view, decided in one place for every door.

import type { Kysely } from "kysely";
import { sql, type ExpressionBuilder } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { roleSatisfies, type OrgRoleName } from "@cobblr/platform-contract/org-roles";
import type { CoreViewsDB } from "./db.js";

export interface ViewReader {
  userId: string | null;
  /** The role the reader holds here; none reads as a guest. */
  role?: string | null;
}

export const curatesViews = (role: string | null | undefined): boolean => !!role && roleSatisfies(role as OrgRoleName, ["owner", "admin"]);

/** A view is someone's to see when it is theirs, or shared and either for
 *  everyone or for their role. An owner or admin sees every shared view. Every
 *  route that takes an id reads through this, so a view a person may not open
 *  answers 404 exactly like one that does not exist: never "forbidden", which
 *  would say it is there. */
export function visibleTo(reader: ViewReader) {
  return (eb: ExpressionBuilder<CoreViewsDB, "core_views_views">) =>
    eb.or([
      curatesViews(reader.role)
        ? eb("owner_user_id", "is", null)
        : eb.and([
            eb("owner_user_id", "is", null),
            eb.or([eb("shared_roles", "is", null), sql<boolean>`${reader.role ?? "guest"} = any(shared_roles)`]),
          ]),
      ...(reader.userId ? [eb("owner_user_id", "=", reader.userId)] : []),
    ]);
}

/** The role a person holds in a workspace now, or null when they are no longer
 *  in it. Asked at the moment of reading, so a removed or demoted person's
 *  scheduled report follows them. */
export async function roleOf(orgId: string, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const meta = platform().db.meta as unknown as Kysely<{ org_memberships: { org_id: string; user_id: string; role: string } }>;
  const row = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).executeTakeFirst();
  return row?.role ?? null;
}
