// Take back an added connection (digifab:remove-added-connection): the handler its manifest entry names. Wired in ./index.ts.
// The Undo of digifab:add-connection, and only that: it removes a connection that
// is nothing but a bridge machine's address, and that has run no job.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { isPlainBridgeConnection } from "../bridge-identity.js";
import { deleteMachineConnection } from "./connections.js";

export function registerRemoveAddedConnectionAction(): void {
  platform().actions.registerHandler("digifab.remove-added-connection", async (ctx) => {
    const id = typeof ctx.args?.connection === "string" ? ctx.args.connection : "";
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const row = id ? await platform().devices.connections().getInternal(ctx.orgId, id) : null;
    if (!row) return { ok: true, summary: "That connection is already gone." };
    const label = (await platform().devices.connections().get(ctx.orgId, id))?.label ?? "the connection";
    // Only what add-connection makes: a bridge machine with an address and no secret.
    if (!(await isPlainBridgeConnection(ctx.orgId, row))) return { ok: false, error: "That connection holds credentials or settings this Undo did not add, so it stays. Remove it in the app if you mean to." };
    const used = await db.selectFrom("digifab_jobs").select("id").where("connection_id", "=", id).limit(1).executeTakeFirst();
    if (used) return { ok: false, error: "That connection has run jobs since it was added, so it stays. Remove it in the app if you mean to." };
    const out = await deleteMachineConnection(db, ctx.orgId, id);
    return out.ok ? { ok: true, summary: `Removed ${label}.` } : { ok: false, error: out.message };
  });
}
