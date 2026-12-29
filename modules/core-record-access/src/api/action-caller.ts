// Who an action runs as, and a refusal said back as the action's answer.
import type { Kysely } from "kysely";
import { platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import { ORG_ROLES } from "@cobblr/platform-contract/org-roles";
import type { RecordAccessDB } from "../db.js";
import { AccessRefusal, type Who } from "../service.js";

export async function whoRuns(ctx: ActionInvokeContext): Promise<Who> {
  const { orgId, userId } = ctx;
  if (!userId) throw new AccessRefusal(403, "needs_a_person", "Someone has to be signed in to do this.");
  // Highest first, so the first one held is the role.
  for (const role of ORG_ROLES) {
    if (await platform().auth.userHasRole({ orgId, userId, minRole: role })) {
      return { orgId, userId, role, db: (await platform().tenants.getDb(orgId)) as Kysely<RecordAccessDB> };
    }
  }
  throw new AccessRefusal(403, "forbidden", "You do not belong to this workspace.");
}

export async function said<T>(fn: () => Promise<T>): Promise<T | { ok: false; error: string }> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AccessRefusal) return { ok: false, error: err.message };
    throw err;
  }
}
