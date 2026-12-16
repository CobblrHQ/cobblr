// Add a machine connection (digifab:add-connection): the handler its manifest entry names. Wired in ./index.ts.
// The same creation as the app's Connect (createMachineConnection), for a printer
// that needs no secret. A kind that does is sent to the page that asks for it.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { addFarmConnection, type FarmDeps } from "../farm-connect.js";
import { findMachine } from "../farm-records.js";
import { buildDriver, createMachineConnection } from "./connections.js";
import { saveDeviceLink } from "./links.js";
import { withTimeout } from "./fleet-device-cache.js";

export function farmDeps(orgId: string, db: Kysely<DigifabDB>): FarmDeps {
  const store = () => platform().devices.connections();
  return {
    bridges: async () => (await platform().edge.listBridges(orgId)).map((b) => ({ bridge: b.bridge, name: b.name, connected: b.connected })),
    existingBaseUrls: async () => (await store().list(orgId)).map((c) => c.base_url),
    create: async (input) => {
      const made = await createMachineConnection(db, orgId, input);
      return made.ok ? { ok: true, id: made.row.id } : { ok: false, message: made.message };
    },
    machine: async (ref) => {
      const m = await findMachine(orgId, ref);
      return m.ok ? { ok: true, id: m.record.id, name: m.record.name } : m;
    },
    devices: async (connectionId) => {
      try {
        const row = await store().getInternal(orgId, connectionId);
        if (!row) return { ok: false, message: "the connection is not there" };
        const driver = await buildDriver(db, orgId, row);
        const list = await withTimeout(driver.listDevices(), 8_000, "it did not answer in time");
        return { ok: true, devices: list.map((d) => ({ id: d.id, name: d.name })) };
      } catch (e) {
        return { ok: false, message: (e as Error).message };
      }
    },
    link: async (l) => {
      await saveDeviceLink(db, orgId, { connection_id: l.connection_id, remote_device_id: l.device.id, remote_device_name: l.device.name, machine_id: l.machine_id, machine_label: l.machine_label });
    },
  };
}

export function registerAddConnectionAction(): void {
  platform().actions.registerHandler("digifab.add-connection", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    return addFarmConnection(farmDeps(ctx.orgId, db), ctx.args ?? {});
  });
  // UNDO: the connection goes again, with the link made to it; it holds no secret and has run nothing yet
  platform().actions.registerUndo("digifab.add-connection", (result) => {
    const d = result as { ok?: unknown; data?: { connection?: unknown } } | null;
    return d?.ok === true && typeof d.data?.connection === "string" ? { action_id: "digifab:remove-added-connection", args: { connection: d.data.connection } } : null;
  });
}
