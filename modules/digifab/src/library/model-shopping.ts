// What a model is short of in filament, put on the shopping list.
//
// The Model panel says "short by 120 g" or "not in your stash" per filament
// slot; this puts exactly those slots on the workspace's Shopping list, in the
// words a shop would use ("Inland PETG Black", 120 g, "For Wall hook"). Asking
// again replaces the lines it made before (a line whose shortfall is gone comes
// off, a changed one is replaced), so the list never holds the same ask twice.
// The list is reached through its own actions, as Patterns does for yarn.

import type { Kysely } from "kysely";
import { platform, type EntityViewer } from "@cobblr/platform-contract";
import type { DigifabDB } from "../db.js";
import { modelNeeds } from "./model-reader.js";
import type { NeedAnswer } from "./model-3mf.js";

export interface ShoppingLine {
  slot: number;
  title: string;
  qty: string;
}

/** The lines for the slots the stash cannot cover: a type already kept is named
 *  as the stash names it (more of that), a filament the stash lacks by its
 *  material and colour. Grams are rounded up: a shop sells whole grams. */
export function shoppingLinesFor(needs: readonly NeedAnswer[]): ShoppingLine[] {
  return needs
    .filter((n) => n.status !== "have")
    .map((n) => {
      const colour = n.color.trim();
      const words = [n.material.trim() || "Filament", colour].filter(Boolean).join(" ");
      return { slot: n.slot, title: n.type?.name ?? `${words} filament`, qty: `${Math.ceil(n.short_by)} g` };
    });
}

export type ModelShopping = { ok: true; added: ShoppingLine[]; item_ids: string[]; covered: number; withdrawn: number } | { ok: false; error: string };

async function invoke(actionId: string, orgId: string, userId: string | null, args: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  try {
    return (await platform().actions.invoke(actionId, {
      orgId,
      userId,
      scope: "workspace",
      event: {
        name: "digifab.model.shopping",
        payload: {},
        actor: { user_id: userId, display_name: null, auth_method: "session", api_token_id: null, api_token_name: null },
        timestamp: new Date().toISOString(),
        trigger_type: "user-invoked",
      },
      args,
    })) as Record<string, unknown> | null;
  } catch (e) {
    console.warn(`[digifab] ${actionId} unavailable:`, (e as Error).message);
    return null;
  }
}

/** Where the lines a model put on the list are remembered. */
export interface ShoppingStore {
  previous(recordId: string): Promise<Array<{ slot: number; list_item_id: string }>>;
  forget(recordId: string): Promise<void>;
  remove(recordId: string, slot: number): Promise<void>;
  keep(recordId: string, slot: number, listItemId: string): Promise<void>;
}

export function tenantShoppingStore(db: Kysely<DigifabDB>): ShoppingStore {
  return {
    previous: (recordId) => db.selectFrom("digifab_model_shopping").select(["slot", "list_item_id"]).where("source_id", "=", recordId).execute(),
    remove: async (recordId, slot) => void (await db.deleteFrom("digifab_model_shopping").where("source_id", "=", recordId).where("slot", "=", slot).execute()),
    forget: async (recordId) => void (await db.deleteFrom("digifab_model_shopping").where("source_id", "=", recordId).execute()),
    keep: async (recordId, slot, listItemId) =>
      void (await db.insertInto("digifab_model_shopping").values({ source_id: recordId, slot, list_item_id: listItemId }).onConflict((oc) => oc.columns(["source_id", "slot"]).doUpdateSet({ list_item_id: listItemId })).execute()),
  };
}

/** Put what a model record is short of on the Shopping list. `invokeAction`
 *  is the list's doors and `needsOf` the stash comparison; a test hands its own. */
export async function addMissingFilament(
  store: ShoppingStore,
  o: { orgId: string; userId: string | null; recordId: string; modelName: string; viewer: EntityViewer },
  invokeAction: typeof invoke = invoke,
  needsOf: typeof modelNeeds = modelNeeds,
): Promise<ModelShopping> {
  const { needs } = await needsOf(o.orgId, o.recordId, o.viewer);
  if (!needs.length) return { ok: false, error: "This model's files do not say what filament they need (a sliced 3MF does)." };
  const lines = shoppingLinesFor(needs);
  const previous = await store.previous(o.recordId);
  for (const p of previous) {
    const result = await invokeAction("lists:withdraw-item", o.orgId, o.userId, { item_id: p.list_item_id });
    if (result?.ok !== true) return { ok: false, error: "The previous shopping request could not be withdrawn. Try again." };
    await store.remove(o.recordId, p.slot);
  }
  const added: ShoppingLine[] = [];
  const itemIds: string[] = [];
  for (const l of lines) {
    const r = (await invokeAction("lists:add-item", o.orgId, o.userId, { listTitle: "Shopping list", title: l.title, qty: l.qty, note: `For ${o.modelName}` })) ?? {};
    const itemId = r.ok === true && typeof r.itemId === "string" ? r.itemId : null;
    if (!itemId) return { ok: false, error: typeof r.error === "string" ? r.error : "The shopping list could not be reached." };
    await store.keep(o.recordId, l.slot, itemId);
    added.push(l);
    itemIds.push(itemId);
  }
  return { ok: true, added, item_ids: itemIds, covered: needs.length - lines.length, withdrawn: previous.length };
}
