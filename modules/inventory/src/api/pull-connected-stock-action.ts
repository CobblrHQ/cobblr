// Pull stock from a connected Spoolman (inventory:pull-connected-stock): the handler its manifest entry names. Wired in ./index.ts.
// The same pull as Sync on the Spoolman connection (POST /spoolman/sync); the key is never shown.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { InventoryDB } from "../db.js";
import { setAutoRead, syncSpoolman } from "./spoolman.js";

/** The connection an action's `connection` argument names, or why none. */
async function named(orgId: string, raw: unknown): Promise<{ id: string; label: string } | { error: string }> {
  const want = typeof raw === "string" ? raw.trim() : "";
  const conns = (await platform().devices.connections().list(orgId)).filter((c) => c.type === "spoolman");
  if (!conns.length) return { error: "No Spoolman is connected." };
  const hit = want ? conns.filter((c) => c.id === want || c.label.toLowerCase() === want.toLowerCase()) : conns.length === 1 ? conns : [];
  return hit.length === 1 ? hit[0]! : { error: `Say which Spoolman: ${conns.map((c) => c.label).join(", ")}.` };
}

export function registerPullConnectedStockAction(): void {
  platform().actions.registerHandler("inventory.set-connected-stock-auto-read", async (ctx) => {
    const raw = ctx.args?.on;
    const on = raw === true || raw === "true" ? true : raw === false || raw === "false" ? false : null;
    if (on === null) return { ok: false, error: "Say on or off." };
    const conn = await named(ctx.orgId, ctx.args?.connection);
    if ("error" in conn) return { ok: false, error: conn.error };
    const out = await setAutoRead(ctx.orgId, conn.id, on);
    if (!out) return { ok: false, error: "That Spoolman connection is not here any more." };
    const state = on ? "on" : "off";
    if (out.was === on) return { ok: true, skipped: true, summary: `Automatic reading of ${out.label} was already ${state}.` };
    return { ok: true, summary: `Automatic reading of ${out.label} is ${state}.`, data: { connection: conn.id, was: out.was } };
  });
  // UNDO: it sets one switch back on the connection it names; no record changes, and nothing else can be lost.
  platform().actions.registerUndo("inventory.set-connected-stock-auto-read", (result) => {
    const r = result as { ok?: unknown; skipped?: unknown; data?: { connection?: string; was?: boolean } } | null;
    if (r?.ok !== true || r.skipped || !r.data?.connection) return null;
    return { action_id: "inventory:set-connected-stock-auto-read", args: { connection: r.data.connection, on: r.data.was === true } };
  });

  platform().actions.registerHandler("inventory.pull-connected-stock", async (ctx) => {
    const conn = await named(ctx.orgId, ctx.args?.connection);
    if ("error" in conn) return { ok: false, error: conn.error };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<InventoryDB>;
    const out = await syncSpoolman(db, ctx.orgId, conn.id, {});
    if (out.status !== 200) return { ok: false, error: out.code === "spoolman_unreachable" ? `${conn.label} did not answer: ${out.message}` : out.message };
    return { ok: true, summary: `Synced ${out.synced} spool${out.synced === 1 ? "" : "s"} from ${conn.label}: ${out.created} new, ${out.updated} updated.`, data: out };
  });
}
