// Take back a device link (digifab:unlink-device): the handler its manifest entry names. Wired in ./index.ts.
// The Undo of digifab:link-device: the printer goes back to the record it was
// linked to before, or to none.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { findMachine } from "../farm-records.js";
import { saveDeviceLink } from "./links.js";
import { familyDeviceLinkChanged } from "../core/families.js";

export function registerUnlinkDeviceAction(): void {
  platform().actions.registerHandler("digifab.unlink-device", async (ctx) => {
    const connection = typeof ctx.args?.connection === "string" ? ctx.args.connection : "";
    const device = typeof ctx.args?.device === "string" ? ctx.args.device : "";
    const machine = typeof ctx.args?.machine === "string" ? ctx.args.machine : "";
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const row = await db.selectFrom("digifab_device_links").select(["id", "remote_device_name", "machine_label", "connection_id", "remote_device_id"]).where("connection_id", "=", connection).where("remote_device_id", "=", device).executeTakeFirst();
    if (!machine) {
      if (row) {
        await familyDeviceLinkChanged(db, ctx.orgId, { kind: "left", link: row });
        await db.deleteFrom("digifab_device_links").where("id", "=", row.id).execute();
      }
      return { ok: true, summary: "The printer is no longer linked to that record." };
    }
    const m = await findMachine(ctx.orgId, machine);
    if (!m.ok) return { ok: false, error: m.message };
    await saveDeviceLink(db, ctx.orgId, { connection_id: connection, remote_device_id: device, remote_device_name: row?.remote_device_name ?? null, machine_id: machine, machine_label: m.record.name });
    return { ok: true, summary: `The printer is linked to ${m.record.name} again.` };
  });
}
