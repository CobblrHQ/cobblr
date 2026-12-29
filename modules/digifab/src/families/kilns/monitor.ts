import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { platform } from "@cobblr/platform-contract";
import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { buildDriverById } from "../../jobs-core.js";
import { finishFiring } from "./store.js";
import { TelemetrySchema } from "./model.js";
export function registerKilnMonitor() {
 // SAYS-WHY: finishes the firing a person already ended, with the outcome and glazes they entered (finish_intent).
 platform().sweeps.register(narrowSweep({ name: "digifab.kiln-finish", module: "digifab", everyMs: 30_000,
  visit: async ({ orgId, db }) => { await recoverKilnFinishes(db as Kysely<DigifabDB>, orgId); },
 }, async ({ db }) => !!await (db as Kysely<DigifabDB>).selectFrom("digifab_firings").select("id").where("ended_at", "is", null).where("finish_intent", "is not", null).limit(1).executeTakeFirst()));
 // SAYS-WHY: Caches the active firing's measured peak and elapsed time; no control or rule is executed here.
 platform().sweeps.register(narrowSweep({ name: "digifab.kiln-monitor", module: "digifab", everyMs: 15000, firstAfterMs: 10000,
  visit: async ({ orgId, db }) => {
   const tenant = db as Kysely<DigifabDB>;
   const active = await tenant.selectFrom("digifab_firings").select(["id", "connection_id", "device_id"]).where("status", "in", ["starting", "running"]).where("ended_at", "is", null).execute();
   await Promise.all(active.map(async firing => {
    if (!firing.connection_id || !firing.device_id) return;
    try {
     const driver = await buildDriverById(tenant, orgId, firing.connection_id);
     const device = (await driver?.listDevices())?.find(d => d.id === firing.device_id);
     const telemetry = TelemetrySchema.parse(device?.raw?.kiln);
     await tenant.updateTable("digifab_firings").set({ peak_c: sql`greatest(coalesce(peak_c, ${telemetry.temperature_c}), ${telemetry.temperature_c})`, duration_hours: sql`nullif(greatest(coalesce(duration_hours, 0), ${telemetry.elapsed_sec / 3600}), 0)` }).where("id", "=", firing.id).where("ended_at", "is", null).where("finish_intent", "is", null).execute();
    } catch (err) { platform().health.notePassFailure("digifab.kiln-monitor", `${orgId}:${firing.id}`, err); }
   }));
  },
 }, hasKilnWork));
}

export async function hasKilnWork({ db }: { db: unknown }): Promise<boolean> {
  return !!await (db as Kysely<DigifabDB>).selectFrom("digifab_firings").select("id")
    .where("status", "in", ["starting", "running"]).where("ended_at", "is", null)
    .where("connection_id", "is not", null).where("device_id", "is not", null).limit(1).executeTakeFirst();
}

// PERMANENT RECONCILE: a committed result may still owe a glaze draw or its acknowledgement.
// BORN WITH: finishFiring persists the result before delivery.
export async function recoverKilnFinishes(db: Kysely<DigifabDB>, orgId: string): Promise<void> {
 let cursor: string | null = null;
 for (;;) {
  let query = db.selectFrom("digifab_firings").selectAll().where("ended_at", "is", null).where("finish_intent", "is not", null).orderBy("id").limit(100);
  if (cursor !== null) query = query.where("id", ">", cursor);
  const rows = await query.execute();
  for (const row of rows) {
   try { await finishFiring(db, orgId, null, row.id, row.finish_intent); }
   catch (error) { platform().health.notePassFailure("digifab.kiln-finish", `${orgId}:${row.id}`, error); }
  }
  if (rows.length < 100) return;
  cursor = rows[rows.length - 1]!.id;
 }
}
