// A printer's own switch for "Purge only when the filament changes". Off until someone turns it on: a file Cobblr
// sends is only rewritten for a printer whose switch is on.
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";

export async function printerPurgesOnChange(db: Kysely<DigifabDB>, connectionId: string, deviceId: string): Promise<boolean> {
  const row = await db.selectFrom("digifab_device_settings").select("purge_on_change").where("connection_id", "=", connectionId).where("remote_device_id", "=", deviceId).executeTakeFirst();
  return row?.purge_on_change === true;
}

export async function setPrinterPurgesOnChange(db: Kysely<DigifabDB>, connectionId: string, deviceId: string, on: boolean): Promise<void> {
  await db
    .insertInto("digifab_device_settings")
    .values({ connection_id: connectionId, remote_device_id: deviceId, camera_url: null, grid_x: null, grid_y: null, sort_order: null, hour_rate: null, hour_rate_currency: null, timelapse: null, camera_watch: null, purge_on_change: on })
    .onConflict((oc) => oc.columns(["connection_id", "remote_device_id"]).doUpdateSet({ purge_on_change: on, updated_at: new Date() }))
    .execute();
}
