// digifab:model-shopping: the page's button and the assistant's one way to put
// a model's missing filament on the Shopping list (library/model-shopping.ts).
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { addMissingFilament, tenantShoppingStore } from "../library/model-shopping.js";

/** The record's own name, for "For <model>" on the list line. */
export async function modelName(orgId: string, recordId: string): Promise<string> {
  const rec = await platform().entities.lookup(orgId, "projects:project", recordId).catch(() => null);
  const f = (rec?.fields ?? {}) as Record<string, unknown>;
  return (typeof f.name === "string" && f.name) || rec?.title || "a model";
}

export function registerModelShopping(): void {
  platform().actions.registerHandler("digifab.model-shopping", async (ctx) => {
    const a = (ctx.args as Record<string, unknown> | null) ?? {};
    const recordId = typeof a.record_id === "string" ? a.record_id : "";
    if (!recordId) return { ok: false, error: "Say which model: its record id, as the Models table lists it." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const r = await addMissingFilament(tenantShoppingStore(db), { orgId: ctx.orgId, userId: ctx.userId, recordId, modelName: await modelName(ctx.orgId, recordId), viewer: { userId: ctx.userId ?? undefined, role: "member" } });
    if (!r.ok) return { ok: false, error: r.error };
    return {
      ok: true,
      summary: r.added.length ? `Put ${r.added.map((l) => `${l.title} (${l.qty})`).join(", ")} on your shopping list.` : "Your stash covers everything this model needs, so nothing was added.",
      added: r.added,
      item_ids: r.item_ids,
    };
  });
  // UNDO: takes back the lines this run put on the list (each only while still unticked: the list's own withdraw refuses a bought one); lines an earlier ask made and this one replaced are not brought back.
  platform().actions.registerUndo("digifab.model-shopping", (result) => {
    const r = result as { ok?: unknown; item_ids?: unknown } | null;
    if (r?.ok !== true || !Array.isArray(r.item_ids)) return null;
    const steps = r.item_ids.filter((id): id is string => typeof id === "string").map((id) => ({ action_id: "lists:withdraw-item", args: { item_id: id } }));
    return steps.length ? steps : null;
  });
}
