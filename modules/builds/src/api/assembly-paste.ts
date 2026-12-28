import { refuseOrderStop } from "../production-stops.js";
import { z } from "zod";
import type { Kysely } from "kysely";
import { ActionRefusal, platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import type { BuildsDB } from "../db.js";
import { assemblyOrderView } from "./assembly-orders.js";
import { assemblyPreflight } from "./assembly-preflight.js";
import { invoke, operator } from "./placement.js";
const Apply = z.object({ order_id: z.string().uuid(), part_id: z.string().uuid(), kind: z.string().min(3).max(120), amount_ml: z.number().finite().positive().max(1_000_000), confirmed_applied: z.literal(true) });
export function registerAssemblyPasteActions() {
 platform().actions.registerHandler("builds.apply-assembly-paste", async ctx => platform().exclusive.serial(`builds:paste:${ctx.orgId}:${String(ctx.args?.order_id)}`, async () => {
  await operator(ctx);
  const p = Apply.parse(ctx.args), db = await platform().tenants.getDb(ctx.orgId) as Kysely<BuildsDB>;
  const saved = await db.selectFrom("builds_planned").select("assembly").where("id", "=", p.order_id).executeTakeFirst();
  if (!saved?.assembly?.paste_intent) await refuseOrderStop(db, ctx.orgId, p.order_id);
  await assemblyPreflight(db, p.order_id, async (row, { spec }) => {
   const a = row.assembly;
   if (!row || !a || !["released", "pasted"].includes(a.state)) throw new ActionRefusal("Release this kit before recording paste application.");
   if (a.paste && !a.paste_intent) {
    if (a.paste.part_id !== p.part_id || a.paste.kind !== p.kind || a.paste.amount_ml !== p.amount_ml) throw new ActionRefusal("This work order already records different paste.");
    return { ...a.paste, handling_revision: 0, applied_by: ctx.userId };
   }
   if (a.paste_intent) {
    if (a.paste_intent.part_id !== p.part_id || a.paste_intent.kind !== p.kind || a.paste_intent.amount_ml !== p.amount_ml) throw new ActionRefusal("This work order already records different paste. Recover its original application.");
    return a.paste_intent;
   }
   if (!spec.stencil_id || !await platform().entities.lookup(ctx.orgId, spec.stencil_kind, spec.stencil_id, { userId: ctx.userId ?? undefined })) throw new ActionRefusal("Link this revision's stencil before applying paste.");
   const part = await platform().entities.lookup(ctx.orgId, p.kind, p.part_id, { userId: ctx.userId ?? undefined }); const stock = part?.fields.stock as { shape?: string; unit?: string } | undefined;
   if (!part || part.retired || stock?.shape !== "liquid" || stock.unit !== "ml") throw new ActionRefusal("Choose available liquid paste measured in ml.");
   const ready = await invoke<{ usable: boolean; reason: string | null; revision: number; state: { lot: string } | null }>(ctx, "inventory:paste-readiness", { partId: p.part_id });
   if (!ready.usable || !ready.state) throw new ActionRefusal(ready.reason ?? "Check this paste's label and handling before use.");
   const saved = { part_id: p.part_id, kind: p.kind, lot_code: ready.state.lot, amount_ml: p.amount_ml, applied_at: new Date().toISOString(), stencil_id: spec.stencil_id, source: `assembly-paste:${row.id}`, handling_revision: ready.revision, applied_by: ctx.userId };
   return saved;
  }, async (trx, row, _board, saved) => {
   if (row.assembly.paste) return saved;
   if (row.assembly.paste_intent) return row.assembly.paste_intent;
   await trx.updateTable("builds_planned").set({ assembly: { ...row.assembly, paste_intent: saved }, updated_at: new Date() }).where("id", "=", row.id).execute();
   return saved;
  }, "Release this kit before recording paste application.");
  const changed = await deliverAssemblyPaste(ctx, db, p.order_id);
  return { ok: true, changed, data: await assemblyOrderView(ctx, p.order_id) };
 }));
}

export async function deliverAssemblyPaste(ctx: ActionInvokeContext, db: Kysely<BuildsDB>, id: string): Promise<boolean> {
  const pending = await db.selectFrom("builds_planned").selectAll().where("id", "=", id).executeTakeFirst();
  const intent = pending?.assembly?.paste_intent;
  if (!intent) return false;
  ctx = { ...ctx, userId: intent.applied_by };
  const latest = await db.selectFrom("builds_planned").selectAll().where("id", "=", id).executeTakeFirst();
  if (latest?.assembly?.paste) return false;
  const handling = await invoke<{ revision: number }>(ctx, "inventory:paste-readiness", { partId: intent.part_id });
  await invoke(ctx, "inventory:use-ready-paste", { partId: intent.part_id, amount_ml: intent.amount_ml, sourceId: intent.source, lot: intent.lot_code, revision: handling.revision });
  const changed = await platform().activity.transaction(ctx.orgId, db, async (trx, log) => {
   const row = await trx.selectFrom("builds_planned").selectAll().where("id", "=", id).forUpdate().executeTakeFirst();
   if (!row?.assembly) throw new ActionRefusal("Reload the work order to recover its paste application.");
   if (row.assembly.paste) return false;
   await trx.updateTable("builds_planned").set({ assembly: { ...row.assembly, state: "pasted", paste: intent, paste_intent: undefined }, updated_at: new Date() }).where("id", "=", row.id).execute();
   await log({ orgId: ctx.orgId, userId: ctx.userId, action: "updated", ref: { module: "builds", entityType: "work-order", entityId: id }, diff: { paste_lot: intent.lot_code, amount_ml: intent.amount_ml } });
   return true;
  });
  return changed;
}
