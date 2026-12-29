import { platform, type ActionInvokeContext } from "@cobblr/platform-contract";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { sql, type Kysely } from "kysely";
import type { BuildsDB } from "../db.js";
import { deliverAssemblyKit } from "./assembly-orders.js";
import { deliverAssemblyPaste } from "./assembly-paste.js";
import { deliverBoardStock } from "./board-revisions.js";
import { deliverPlacementPreparation, deliverPlacementConsumption } from "./placement.js";
import { deliverInspection } from "./inspection.js";
import { deliverReflowProfile } from "./reflow.js";

const pendingOrder = sql<boolean>`(assembly ?| array['kit_intent','paste_intent','placement_intent','consume_intent','finish_stock_intent','finish_intent'] or assembly->'reflow'->>'profile_pending' = 'true')`;
const pendingBoard = sql<boolean>`metadata->'assembly'->'stock_intents' ?| array['blank','stencil']`;
function context(orgId: string): ActionInvokeContext {
 return { orgId, userId: null, args: {}, event: { name: "builds.delivery-recovery", payload: {}, timestamp: new Date().toISOString(), trigger_type: "schedule", actor: { user_id: null, display_name: null, auth_method: "system" } } };
}

// PERMANENT RECONCILE: delivery uses only committed, authorized intentions, never a physical Start.
// BORN WITH: the assembly actions persist each intention before calling these same delivery helpers.
export async function recoverAssemblyDeliveries(db: Kysely<BuildsDB>, orgId: string): Promise<void> {
 const ctx = context(orgId);
 let cursor: string | null = null;
 for (;;) {
  let query = db.selectFrom("builds_planned").select("id").where(pendingOrder).orderBy("id").limit(100);
  if (cursor) query = query.where("id", ">", cursor);
  const rows = await query.execute();
  for (const row of rows) {
   const steps = [
    ["kit", () => deliverAssemblyKit(ctx, db, row.id)],
    ["paste", () => deliverAssemblyPaste(ctx, db, row.id)],
    ["placement", () => deliverPlacementPreparation(ctx, db, row.id)],
    ["consume", () => deliverPlacementConsumption(ctx, db, row.id)],
    ["finish", () => deliverInspection(ctx, db, row.id)],
    ["reflow", () => deliverReflowProfile(orgId, db, row.id)],
   ] as const;
   for (const [operation, deliver] of steps) {
    try { await platform().exclusive.serial(`builds:${operation}:${orgId}:${row.id}`, async () => { await deliver(); }); }
    catch (error) { platform().health.notePassFailure("builds.assembly-delivery", `${orgId}:${row.id}:${operation}`, error); }
   }
  }
  if (rows.length < 100) break;
  cursor = rows[rows.length - 1]!.id;
 }
 cursor = null;
 for (;;) {
  let query = db.selectFrom("builds_builds").select("id").where(pendingBoard).orderBy("id").limit(100);
  if (cursor) query = query.where("id", ">", cursor);
  const rows = await query.execute();
  for (const row of rows) for (const kind of ["blank", "stencil"] as const) {
   try { await platform().exclusive.serial(`builds:revision-stock:${orgId}:${row.id}:${kind}`, () => deliverBoardStock(ctx, db, row.id, kind)); }
   catch (error) { platform().health.notePassFailure("builds.assembly-delivery", `${orgId}:${row.id}:${kind}`, error); }
  }
  if (rows.length < 100) return;
  cursor = rows[rows.length - 1]!.id;
 }
}
export async function hasAssemblyDeliveryWork({ db }: { db: unknown }): Promise<boolean> {
 const tenant = db as Kysely<BuildsDB>;
 return !!await tenant.selectFrom("builds_planned").select("id").where(pendingOrder).limit(1).executeTakeFirst()
  || !!await tenant.selectFrom("builds_builds").select("id").where(pendingBoard).limit(1).executeTakeFirst();
}
export function registerAssemblyRecovery(): void {
 // SAYS-WHY: finishes a board order or revision a person already started, from what they saved; it orders nothing on its own.
 platform().sweeps.register(narrowSweep({ name: "builds.assembly-delivery", module: "builds", everyMs: 30_000,
  visit: async ({ db, orgId }) => { await recoverAssemblyDeliveries(db as Kysely<BuildsDB>, orgId); },
 }, hasAssemblyDeliveryWork));
}
