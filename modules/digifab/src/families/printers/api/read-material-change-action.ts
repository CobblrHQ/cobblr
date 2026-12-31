// Where a printer's guided filament change stands (digifab:read-material-change, #10291): the handler its manifest entry names. Wired in ../index.ts.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { viewOfMachine } from "../filament-change-run.js";

export function registerReadMaterialChangeAction(): void {
  platform().actions.registerHandler("digifab.read-material-change", async (ctx) => {
    const machineId = typeof ctx.args?.machine_id === "string" ? ctx.args.machine_id.trim() : "";
    if (!machineId) return { ok: false, error: "Say which printer." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const view = await viewOfMachine(ctx.orgId, db, machineId);
    return { ok: true, summary: view.change ? view.change.says : `No filament change has been started on ${view.printer.name}.`, data: view };
  });
}
