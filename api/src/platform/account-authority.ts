// Who a workspace admin may act on at the account level.
//
// A person's password and their phone sign-in belong to the ACCOUNT, which can
// reach other workspaces, their vault and their personal connections: not to
// any one workspace. A workspace role may therefore act on an account only when
// the account belongs to this workspace alone, does not outrank the actor and
// is not a platform operator. One function holds that rule for every route that
// sets a credential for somebody else, and for the screen that offers the
// button (offered means allowed).

import { meta } from "../db/meta.js";
import { isPlatformAdmin } from "../auth/middleware.js";
import { canActOnRole } from "../auth/capability.js";

export type AccountRefusalReason = "outranks" | "platform_account" | "member_elsewhere";
export type AccountAct = "password" | "phone";

export interface AccountTarget {
  id: string;
  email: string;
  role: string;
}

const WHAT: Record<AccountAct, string> = {
  password: "set their password",
  phone: "sign in their phone",
};

/** Plain words for a refusal, saying what the person can do themselves. */
export function accountRefusalMessage(reason: AccountRefusalReason, act: AccountAct): string {
  if (reason === "outranks") return act === "password" ? "You can't reset the password of a member who outranks you." : "You can't sign in someone who outranks you.";
  if (reason === "platform_account") return `This is a platform account, so only the person can ${WHAT[act]}.`;
  return act === "password"
    ? "This person also belongs to another workspace, so only they can change their password. They can choose Forgot password on the sign-in page and a reset link is emailed to them."
    : "This person also belongs to another workspace, so only they can sign their phone in: from Pair phone in their own menu.";
}

/** The refusal for each target (null where the actor may act), in one read. */
export async function accountRefusals(orgId: string, actorRole: string, targets: readonly AccountTarget[]): Promise<Map<string, AccountRefusalReason | null>> {
  const elsewhere = new Set<string>();
  if (targets.length > 0) {
    const rows = await meta
      .selectFrom("org_memberships")
      .select("user_id")
      .where("user_id", "in", targets.map((t) => t.id))
      .where("org_id", "!=", orgId)
      .execute();
    for (const r of rows) elsewhere.add(r.user_id);
  }
  const out = new Map<string, AccountRefusalReason | null>();
  for (const t of targets) {
    out.set(
      t.id,
      !canActOnRole(actorRole, t.role) ? "outranks" : isPlatformAdmin(t.email) ? "platform_account" : elsewhere.has(t.id) ? "member_elsewhere" : null,
    );
  }
  return out;
}

export async function accountRefusal(orgId: string, actorRole: string, target: AccountTarget): Promise<AccountRefusalReason | null> {
  return (await accountRefusals(orgId, actorRole, [target])).get(target.id) ?? null;
}
