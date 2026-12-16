// Refresh a connection's devices (digifab:refresh-connection-devices): the handler its manifest entry names. Wired in ./index.ts.
// Asks the manager now, past the floor's short memory, and says what it answered
// or why it could not.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { availableDriverKeys } from "../drivers/registry.js";
import { refreshFarmConnection } from "../farm-connect.js";
import { forgetDeviceCache } from "./fleet-device-cache.js";
import { devicesOf } from "./link-device-action.js";

export function registerRefreshConnectionDevicesAction(): void {
  platform().actions.registerHandler("digifab.refresh-connection-devices", async (ctx) => {
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const driveable = new Set(await availableDriverKeys(db));
    return refreshFarmConnection(
      {
        connections: async () => (await platform().devices.connections().list(ctx.orgId)).filter((c) => driveable.has(c.type)).map((c) => ({ id: c.id, label: c.label })),
        forget: forgetDeviceCache,
        devices: async (id) => {
          const seen = await devicesOf(db, ctx.orgId, id);
          return seen.ok ? { ok: true, devices: seen.devices.map((d) => ({ id: d.id, name: d.name, state: d.state ?? null })) } : seen;
        },
      },
      typeof ctx.args?.connection === "string" ? ctx.args.connection.trim() : "",
    );
  });
}
