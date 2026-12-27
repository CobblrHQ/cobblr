import { platform } from "@cobblr/platform-contract";
import { readMaterialOutlook } from "../read-material-outlook.js";
import type { MaterialDelivery } from "../material-outlook.js";

export async function outlook(orgId: string, userId: string | null) {
  const incoming = await platform().actions.invoke("purchases:incoming-materials", {
    orgId, userId, scope: "workspace", args: {},
    event: { name: null, payload: {}, actor: { user_id: userId, display_name: null, auth_method: "session" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
  }).catch(() => null) as { ok?: boolean; items?: MaterialDelivery[] } | null;
  return readMaterialOutlook(orgId, incoming?.ok ? incoming.items ?? [] : [], incoming?.ok === true && Array.isArray(incoming.items), userId ? await platform().accounts.dayFor(userId) : undefined, userId ? await platform().auth.entityReader(orgId, userId) : undefined);
}
export function registerMaterialOutlookAction(): void {
  platform().actions.registerHandler("builds.material-outlook", ctx => outlook(ctx.orgId, ctx.userId));
}
