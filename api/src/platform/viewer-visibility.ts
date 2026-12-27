import { z } from "zod";
import { meta } from "../db/meta.js";

export const ViewerVisibilityInput = z.object({ money: z.boolean(), personal: z.boolean() }).strict();
export async function setViewerVisibility(orgId: string, userId: string | null, input: unknown) {
  const parsed = ViewerVisibilityInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Say whether money and personal details may be shown." };
  return meta.transaction().execute(async trx => {
    const member = userId ? await trx.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).forUpdate().executeTakeFirst() : null;
    // role-gate: exact — opening private information to visitors is the owner's decision.
    if (member?.role !== "owner") return { ok: false, error: "Only the workspace owner can open private information to viewers." };
    await trx.updateTable("orgs").set({ viewer_money: parsed.data.money, viewer_personal: parsed.data.personal }).where("id", "=", orgId).execute();
    return { ok: true, summary: "Updated what viewers may read. They still cannot change anything." };
  });
}
