// /api/v1/orgs/:slug/modules/digifab/connections —
// CRUD + test + list-printers + resolve. Managing farm connections is
// owner/admin only. API credentials are encrypted at write and never returned.
//
// The connections TABLE moved to core-devices (the device substrate). This router
// keeps its URL contract (the web is unchanged) but delegates all DATA ops to the
// platform connection store — `platform().devices.connections()` — which owns
// core_devices_connections. The DRIVER ops (test/printers/resolve) stay here: they
// fetch the connection (with creds) from the store and build a driver via digifab's
// registry. See docs/architecture/core-devices-extraction.md §6.

import { familyDeviceLinkChanged } from "../core/families.js";
import { BenchConnectionConfig } from "../bench-config.js";
import { familyConnectionCreated } from "../core/families.js";
import { readBridgeConfig, readEdgeConfig, publicBridgeConfig } from "../bridge-identity.js";
import { holdsSecret, secretKeysOf, secretAgainSentence } from "../farm-connect.js";
import { Router } from "express";
import { z } from "zod";
import { platform } from "@cobblr/platform-contract";
import { tenantDb, tenantContext, sessionUser } from "../db.js";
import { asyncHandler, badBody, requireRole } from "./util.js";
import { requireCapability } from "@cobblr/platform-contract/action-gate";
import { resolveDriver, availableDriverKeys, availableDriverNames } from "../drivers/registry.js";
import { buildEdgeRelay, reverseBuildIfCommitted, markJobTerminal } from "../jobs-core.js";
import { assertSafeMachineUrl } from "../drivers/ssrf.js";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import type { MachineDriver } from "../drivers/types.js";
import type { DeviceConnectionInternal } from "@cobblr/platform-contract";
import { optionalText } from "@cobblr/platform-contract/optional-fields";

export const connectionsRouter = Router({ mergeParams: true });

const store = () => platform().devices.connections();

const ConnectionCreate = z.object({
  type: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  base_url: z.string().min(1).max(500),
  api_key: optionalText(500),
  username: z.string().max(200).optional(), // none-refused-ok: a column of this name is NOT NULL, so a null stays refused here
  password: optionalText(500),
  config: BenchConnectionConfig.optional(),
});

const ConnectionUpdate = z.object({
  label: z.string().min(1).max(120).optional(), // none-refused-ok: a connection always has a label
  base_url: z.string().min(1).max(500).optional(), // none-refused-ok: a connection always has an address
  api_key: z.string().max(500).nullable().optional(),
  username: z.string().max(200).nullable().optional(),
  password: z.string().max(500).nullable().optional(),
  enabled: z.boolean().optional(),
  config: BenchConnectionConfig.optional(),
  // A bridge machine's address and port: the printer's own, kept in its edge settings.
  host: z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9._:-]+$/).optional(), // none-refused-ok: an address is never blank
  port: z.string().trim().regex(/^\d{1,5}$/).optional(), // none-refused-ok: a port is a number
  // The stored password, key or code typed again for a new address.
  secret_again: z.string().max(500).optional(), // none-refused-ok: blank means not typed
});

/** Raw create-creds blob from the provided fields (omit empties). */
function credsFrom(d: { api_key?: string | null; username?: string | null; password?: string | null }): Record<string, unknown> {
  const c: Record<string, unknown> = {};
  if (d.api_key) c.apiKey = d.api_key;
  if (d.username) c.username = d.username;
  if (d.password) c.password = d.password;
  return c;
}

/** Build a live driver from an internal connection row (decrypts creds). The
 *  digifab db is still needed for the installed-driver (digifab_drivers) lookup. */
export async function buildDriver(db: Kysely<DigifabDB>, orgId: string, row: DeviceConnectionInternal): Promise<MachineDriver> {
  let creds: Record<string, unknown> = {};
  if (row.credentials_enc) {
    creds = await platform().integrations.decryptCredentials(orgId, row.credentials_enc);
  }
  return resolveDriver(
    db,
    row.type,
    {
      baseUrl: row.base_url,
      apiKey: (creds.apiKey as string | undefined) ?? null,
      username: (creds.username as string | undefined) ?? null,
      password: (creds.password as string | undefined) ?? null,
      extra: { creds },
    },
    row.id,
    // A cobblr-edge:// connection routes through the tunnel here too, so testing
    // it + listing its devices works the moment the bridge is online — not just
    // job send/poll (which already built the relay). Carries the machine config so
    // a dynamic-config bridge configures the driver on the fly.
    buildEdgeRelay(orgId, row.base_url, creds.edge as { driver?: unknown; config?: unknown } | undefined, creds.shared as { owner_org?: unknown } | undefined),
  );
}

/** Why this address may not be a machine's, or null. Only http(s) is policed;
 *  non-http sentinels (mock://) never get fetched. */
export async function unsafeMachineUrl(url: string): Promise<string | null> {
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    await assertSafeMachineUrl(url);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

async function safeUrl(res: import("express").Response, url: string): Promise<boolean> {
  const why = await unsafeMachineUrl(url);
  if (why === null) return true;
  res.status(400).json({ error: { code: "unsafe_url", message: why } });
  return false;
}

export type NewConnection = z.infer<typeof ConnectionCreate>;

/** The one way a machine connection is made: the Add dialog, the bridge setup
 *  and digifab:add-connection all end here, so the checks and the encrypted
 *  place a bridge machine's config is kept cannot differ between them. */
export async function createMachineConnection(
  db: Kysely<DigifabDB>,
  orgId: string,
  input: NewConnection,
): Promise<{ ok: true; row: Awaited<ReturnType<ReturnType<typeof store>["create"]>> } | { ok: false; status: number; code: string; message: string }> {
  if (!(await availableDriverKeys(db)).includes(input.type)) {
    return { ok: false, status: 400, code: "unknown_driver", message: `no driver "${input.type}" installed` };
  }
  const unsafe = await unsafeMachineUrl(input.base_url);
  if (unsafe !== null) return { ok: false, status: 400, code: "unsafe_url", message: unsafe };
  // For an edge_adapter machine, the config (driver + host + API key) is what
  // the bridge needs to reach the machine — store it ENCRYPTED in creds (it can
  // hold a printer API key), not the plaintext public config column.
  const isEdge = input.type === "edge_adapter";
  const row = await store().create(orgId, {
    type: input.type,
    label: input.label,
    base_url: input.base_url,
    creds: { ...credsFrom(input), ...(isEdge && input.config ? { edge: input.config } : {}) },
    config: isEdge ? (input.config ? publicBridgeConfig(input.config) : undefined) : input.config,
  });
  // event-loss-ok: The connection store retains its own change event; this compatibility notice does not control device watching.
  void platform().events.emit("digifab.connection.created", { orgId, rowId: row.id });
  // A printer that joins has its camera found now, not at the next round.
  familyConnectionCreated(orgId);
  return { ok: true, row };
}

/** Write a bridge connection's new name and/or edge settings (address, port). The one place
 *  the app's Edit and digifab:update-connection both end, so what each may change is said once. */
export async function saveConnectionEdge(orgId: string, id: string, patch: { label?: string; edge?: Record<string, unknown> }): Promise<void> {
  const row = await store().update(orgId, id, {
    ...(patch.label !== undefined ? { label: patch.label } : {}),
    ...(patch.edge ? { creds: { edge: patch.edge }, config: publicBridgeConfig(patch.edge) } : {}),
  });
  // event-loss-ok: The connection store retains its own change event; this compatibility notice does not control device watching.
  if (row) void platform().events.emit("digifab.connection.updated", { orgId, rowId: row.id });
}

connectionsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    // The device-connection store is SHARED across modules (inventory keeps its
    // Spoolman connection here too). Show only connections digifab can drive —
    // its own driver types — so a Spoolman (or other) connection never leaks in.
    const type_names = await availableDriverNames(tenantDb(req));
    const types = Object.keys(type_names);
    const driveable = new Set(types);
    const items = (await store().list(ctx.org.id)).filter((c) => driveable.has(c.type));
    res.json({ items: await platform().db.fanOut(ctx.org.id, items, async (c) => (c.type === "edge_adapter" ? { ...c, config: await readBridgeConfig(ctx.org.id, c.id) } : c)), types, type_names });
  }),
);

// AI-REACH: exempt — takes a machine manager's credentials; the assistant
// never handles a secret
connectionsRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = ConnectionCreate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    const control=(parsed.data.config?.config || parsed.data.config) as {control_enabled?:boolean}|undefined;
    if(control?.control_enabled===true&&!await platform().auth.userHasRole({orgId:ctx.org.id,userId:sessionUser(req)?.id || "",minRole:"owner"}))return void res.status(403).json({error:{code:"owner_required",message:"Only the owner can enable instrument control."}});
    const made = await createMachineConnection(tenantDb(req), ctx.org.id, parsed.data);
    if (!made.ok) return void res.status(made.status).json({ error: { code: made.code, message: made.message } });
    const row = made.row;
    res.status(201).json(row);
  }),
);

connectionsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    const row = await store().get(ctx.org.id, req.params.id!);
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "no such connection" } });
    res.json(row);
  }),
);

// AI-REACH: exempt — replaces a manager's credentials or the address they are
// sent to; the assistant never handles or redirects a secret. Its name, address
// and port are the assistant's digifab:update-connection, which refuses a secret.
connectionsRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const parsed = ConnectionUpdate.safeParse(req.body);
    if (!parsed.success) return badBody(res, parsed.error);
    const ctx = tenantContext(req);
    if (parsed.data.base_url !== undefined && !(await safeUrl(res, parsed.data.base_url))) return;
    const existing = await store().get(ctx.org.id, req.params.id!);
    if (!existing) return void res.status(404).json({ error: { code: "not_found", message: "no such connection" } });
    const control=(parsed.data.config?.config || parsed.data.config) as {control_enabled?:boolean}|undefined;
    if(control?.control_enabled===true&&!await platform().auth.userHasRole({orgId:ctx.org.id,userId:sessionUser(req)?.id || "",minRole:"owner"}))return void res.status(403).json({error:{code:"owner_required",message:"Only the owner can enable instrument control."}});
    const creds: Record<string, unknown> = {};
    if (parsed.data.api_key !== undefined) creds.apiKey = parsed.data.api_key;
    if (parsed.data.username !== undefined) creds.username = parsed.data.username;
    if (parsed.data.password !== undefined) creds.password = parsed.data.password;
    // Mirror the CREATE path for an edge machine: its `config` (driver + host +
    // apiKey) is what rides down the tunnel — it belongs ENCRYPTED in creds.edge.
    // Writing it to the plaintext config column both leaked the printer key and
    // was a silent no-op (the driver-build path only reads creds.edge).
    const isEdge = existing.type === "edge_adapter";
    if (isEdge && parsed.data.config) creds.edge = parsed.data.config;
    // A new address or port for a bridge machine: its stored password, key or
    // code was typed for the address it had, so it must be typed again for the
    // new one (secret_again); a secret never goes to another machine. The
    // assistant's digifab:update-connection never takes one, so it refuses these.
    if (isEdge && !parsed.data.config && (parsed.data.host !== undefined || parsed.data.port !== undefined)) {
      const now = await readEdgeConfig(ctx.org.id, existing.id);
      const host = parsed.data.host ?? (typeof now.host === "string" ? now.host : "");
      const port = parsed.data.port ?? (now.port == null ? "" : String(now.port));
      const moved = host.toLowerCase() !== String(now.host ?? "").toLowerCase() || port !== (now.port == null ? "" : String(now.port));
      const edge: Record<string, unknown> = { ...now, host, ...(port ? { port } : {}) };
      if (moved && holdsSecret(now)) {
        const keys = secretKeysOf(now);
        const again = parsed.data.secret_again?.trim();
        if (!again || keys.length !== 1) return void res.status(409).json({ error: { code: "secret_needed_again", message: secretAgainSentence(existing.label) } });
        for (const k of keys) edge[k] = k === keys[0] ? again : undefined;
      }
      creds.edge = edge;
    }
    const row = await store().update(ctx.org.id, req.params.id!, {
      label: parsed.data.label,
      base_url: parsed.data.base_url,
      enabled: parsed.data.enabled,
      config: isEdge ? (parsed.data.config ? publicBridgeConfig(parsed.data.config) : undefined) : parsed.data.config,
      creds: Object.keys(creds).length ? (creds as Record<string, string | null>) : undefined,
    });
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "no such connection" } });
    // event-loss-ok: The connection store retains its own change event; this compatibility notice does not control device watching.
    void platform().events.emit("digifab.connection.updated", { orgId: ctx.org.id, rowId: row.id });
    res.json(row);
  }),
);

/** Remove a connection and everything hanging off it. The route and the Undo
 *  of digifab:add-connection both end here. */
export async function deleteMachineConnection(
  db: Kysely<DigifabDB>,
  orgId: string,
  id: string,
): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
  const layout = await db.selectFrom("digifab_laser_plans").select("id").where("connection_id", "=", id).where("run_id", "is not", null).executeTakeFirst();
  if (layout) return { ok: false, status: 409, code: "laser_run_exists", message: "Keep the connection used by a saved laser production run. Disable it instead of deleting it." };
  // Clean up everything hanging off the connection (the FKs were deliberately
  // dropped in 0008). Orphans weren't cosmetic: a live job kept a dead poll
  // loop, and a pool member pointing at a dead connection made every assign
  // pass build-and-fail a driver forever.
  const live = await db
    .selectFrom("digifab_jobs")
    .select(["id", "status", "connection_id", "target_device"])
    .where("connection_id", "=", id)
    .where("status", "not in", ["completed", "failed", "cancelled"])
    .execute();
  for (const j of live) {
    // Same gate: if the job was on a machine, something is still on that bed.
    // (The links are deleted below, so this mostly matters when a connection
    // is re-added to the same hardware — the bed does not forget.)
    await markJobTerminal(db, j, "cancelled", { error: "connection removed" });
    await reverseBuildIfCommitted(db, orgId, j.id, "connection removed");
  }
  await db.deleteFrom("digifab_laser_profiles").where("connection_id", "=", id).execute();
  await db.deleteFrom("digifab_laser_plans").where("connection_id", "=", id).where("run_id", "is", null).execute();
  // The printers on it leave the farm: their update channels are archived while the connection still says what it is.
  for (const l of await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id", "machine_label", "remote_device_name"]).where("connection_id", "=", id).execute()) await familyDeviceLinkChanged(db, orgId, { kind: "left", link: l });
  await db.deleteFrom("digifab_device_links").where("connection_id", "=", id).execute();
  await db.deleteFrom("digifab_pool_members").where("connection_id", "=", id).execute();
  await db.deleteFrom("digifab_device_attention").where("connection_id", "=", id).execute();
  await db.deleteFrom("digifab_device_settings").where("connection_id", "=", id).execute();
  await db.deleteFrom("digifab_device_snapshots").where("connection_id", "=", id).execute();
  await db.deleteFrom("digifab_camera_last_picture").where("connection_id", "=", id).execute();
  await store().remove(orgId, id);
  // event-loss-ok: The connection store retains its own change event; this compatibility notice does not control device watching.
  void platform().events.emit("digifab.connection.deleted", { orgId, rowId: id });
  return { ok: true };
}

// AI-REACH: exempt — deletes a manager's stored credentials for good and cuts
// every machine on it off; no undo can bring a secret back
connectionsRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    if (!requireRole(req, res, "owner", "admin")) return;
    const out = await deleteMachineConnection(tenantDb(req), tenantContext(req).org.id, req.params.id!);
    if (!out.ok) return void res.status(out.status).json({ error: { code: out.code, message: out.message } });
    res.status(204).end();
  }),
);

// ── driver operations (still here — they build a fabrication driver) ─────────

/** Ask a connection's manager whether it answers with the stored credentials,
 *  and stamp what it said. The route and digifab:test-connection share it; the
 *  result is the driver's verdict, never the credentials. Takes an id or label. */
export async function testMachineConnection(
  db: Kysely<DigifabDB>,
  orgId: string,
  ref: string,
  /** The page's Test stamps when the connection was last tried; the assistant's asks and writes nothing. */
  opts: { record: boolean } = { record: true },
): Promise<{ found: false } | { found: true; id: string; result: Awaited<ReturnType<MachineDriver["testConnection"]>> }> {
  const row = await store().getInternal(orgId, ref);
  if (!row) return { found: false };
  const driver = await buildDriver(db, orgId, row);
  const result = await driver.testConnection();
  if (opts.record) {
    await store().setProbe(orgId, row.id, result.capabilities as unknown as Record<string, unknown>, result.ok ? "ok" : `error: ${result.detail ?? "unknown"}`);
    // event-loss-ok: The connection store retains its own change event; this compatibility notice does not control device watching.
    void platform().events.emit("digifab.connection.tested", { orgId, rowId: row.id, ok: result.ok });
  }
  return { found: true, id: row.id, result };
}

// AI-ACTION: digifab:test-connection
connectionsRouter.post(
  "/:id/test",
  asyncHandler(async (req, res) => {
    if (!(await requireCapability(req, res, "digifab:test-connection"))) return;
    const out = await testMachineConnection(tenantDb(req), tenantContext(req).org.id, req.params.id!);
    if (!out.found) return void res.status(404).json({ error: { code: "not_found", message: "no such connection" } });
    res.json(out.result);
  }),
);

connectionsRouter.get(
  "/:id/printers",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    const row = await store().getInternal(ctx.org.id, req.params.id!);
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "no such connection" } });
    const driver = await buildDriver(tenantDb(req), ctx.org.id, row);
    res.json({ items: await driver.listDevices() });
  }),
);

connectionsRouter.get(
  "/:id/resolve/:fileId",
  asyncHandler(async (req, res) => {
    const ctx = tenantContext(req);
    const row = await store().getInternal(ctx.org.id, req.params.id!);
    if (!row) return void res.status(404).json({ error: { code: "not_found", message: "no such connection" } });
    const driver = await buildDriver(tenantDb(req), ctx.org.id, row);
    res.json(await driver.resolvePlacement(req.params.fileId!));
  }),
);
