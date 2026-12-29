import { platform } from "@cobblr/platform-contract";

export async function mayReadCosts(orgId: string, userId: string | null, hiddenByWire: readonly string[] = []): Promise<boolean> {
  const admin = !!userId && await platform().auth.userHasRole({ orgId, userId, minRole: "admin" });
  const viewer = { ...(userId ? { userId } : {}), role: admin ? "admin" as const : "member" as const };
  const hidden = new Set(hiddenByWire);
  for (const kind of ["builds:job", "estimates:work-centre", "inventory:part"]) {
    for (const field of await platform().entities.hiddenFields(orgId, kind, viewer)) hidden.add(field);
  }
  return !["cost", "costs", "cost_rate", "labour_rate", "machine_rate", "setup_rate", "outside_cost", "material", "labour", "burden", "outside", "scrapped"].some((field) => hidden.has(field));
}
