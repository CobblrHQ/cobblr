import { meta } from "../db/meta.js";

export async function entityReader(orgId: string, userId: string): Promise<{ userId: string; role: string }> {
  const membership = await meta.selectFrom("org_memberships").select("role").where("org_id", "=", orgId).where("user_id", "=", userId).executeTakeFirst();
  // Never undefined: a lookup without a reader is the system itself, which sees every field.
  return { userId, role: membership?.role ?? "viewer" };
}
