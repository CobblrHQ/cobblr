// Link a device to a machine record (digifab:link-device): the handler its manifest entry names. Wired in ./index.ts.
// Says which printer a connection lists is which machine record: the same link
// the machine's page makes (saveDeviceLink), found by device, serial or the
// record's own serial number instead of picked from a list.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import type { RemoteDevice } from "../drivers/types.js";
import { availableDriverKeys } from "../drivers/registry.js";
import { findMachine } from "../farm-records.js";
import { linkFarmDevice } from "../farm-connect.js";
import { buildDriver } from "./connections.js";
import { saveDeviceLink } from "./links.js";
import { withTimeout } from "./fleet-device-cache.js";

const serialOf = (d: RemoteDevice) => (typeof d.raw?.serial === "string" ? d.raw.serial : typeof d.raw?.dev_id === "string" ? d.raw.dev_id : "");

/** The devices a connection lists now, or the sentence for why it cannot say. */
export async function devicesOf(db: Kysely<DigifabDB>, orgId: string, connectionId: string): Promise<{ ok: true; devices: RemoteDevice[] } | { ok: false; message: string }> {
  try {
    const row = await platform().devices.connections().getInternal(orgId, connectionId);
    if (!row) return { ok: false, message: "the connection is not there" };
    const driver = await buildDriver(db, orgId, row);
    return { ok: true, devices: await withTimeout(driver.listDevices(), 10_000, "it did not answer in time") };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

export function registerLinkDeviceAction(): void {
  platform().actions.registerHandler("digifab.link-device", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const driveable = new Set(await availableDriverKeys(db));
    return linkFarmDevice(
      {
        machine: (ref) => findMachine(ctx.orgId, ref),
        connections: async () => (await platform().devices.connections().list(ctx.orgId)).filter((c) => driveable.has(c.type) && c.enabled !== false).map((c) => ({ id: c.id, label: c.label })),
        devices: async (id) => {
          const seen = await devicesOf(db, ctx.orgId, id);
          return seen.ok ? { ok: true, devices: seen.devices.map((d) => ({ id: d.id, name: d.name, serial: serialOf(d) })) } : seen;
        },
        links: () => db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id", "machine_id"]).execute(),
        save: async (l) => {
          await saveDeviceLink(db, ctx.orgId, { connection_id: l.connection_id, remote_device_id: l.device.id, remote_device_name: l.device.name, machine_id: l.machine_id, machine_label: l.machine_label });
        },
      },
      ctx.args ?? {},
    );
  });
  // UNDO: the printer goes back to the record it was linked to, or to none
  platform().actions.registerUndo("digifab.link-device", (result) => {
    const d = result as { ok?: unknown; data?: { connection?: string; device?: string; machine?: string; previous_machine?: string | null } } | null;
    if (d?.ok !== true || !d.data?.connection || !d.data.device || d.data.machine === d.data.previous_machine) return null;
    return { action_id: "digifab:unlink-device", args: { connection: d.data.connection, device: d.data.device, ...(d.data.previous_machine ? { machine: d.data.previous_machine } : {}) } };
  });
}
