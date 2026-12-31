// Let Cobblr answer one printer's "is it coming out?" itself (digifab:set-material-auto-answer, #10291): the handler its manifest entry names. Wired in ../index.ts.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { autoConfirmOf, setAutoConfirm } from "../filament-change-run.js";

export function registerSetMaterialAutoAnswerAction(): void {
  platform().actions.registerHandler("digifab.set-material-auto-answer", async (ctx) => {
    const machineId = typeof ctx.args?.machine_id === "string" ? ctx.args.machine_id.trim() : "";
    const mode = typeof ctx.args?.mode === "string" ? ctx.args.mode.trim().toLowerCase() : "";
    if (!machineId) return { ok: false, error: "Say which printer." };
    if (mode !== "on" && mode !== "off") return { ok: false, error: "Say on or off." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const link = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id"]).where("machine_id", "=", machineId).orderBy("created_at").executeTakeFirst();
    if (!link) return { ok: false, error: "That printer is not linked to a connection." };
    await setAutoConfirm(db, link.connection_id, link.remote_device_id, mode === "on");
    const on = await autoConfirmOf(db, link.connection_id, link.remote_device_id);
    return { ok: true, summary: on ? "Cobblr answers “is it coming out?” itself while this printer feels filament in its head, and says when it did." : "A person answers “is it coming out?” on this printer.", data: { on } };
  });
}
