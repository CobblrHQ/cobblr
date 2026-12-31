// Start a printer's guided filament change (digifab:change-material, #10291): the planner and the handler its manifest entry names. Wired in ../index.ts.
// Its questions are only ever a person's to answer, on the printer's page or in the room (filament-change.ts).
import { platform } from "@cobblr/platform-contract";
import { planOfChange, startChange } from "../filament-change-run.js";

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export function registerChangeMaterialAction(): void {
  const actions = platform().actions;
  actions.registerPlanner("digifab.change-material", async (ctx) => {
    const machineId = text(ctx.args?.machine_id);
    return machineId ? planOfChange(ctx.orgId, { machineId, mode: "change", partId: text(ctx.args?.part_id) || null }) : { error: "Say which printer." };
  });
  actions.registerHandler("digifab.change-material", async (ctx) => {
    const machineId = text(ctx.args?.machine_id);
    if (!machineId) return { ok: false, error: "Say which printer." };
    const started = await startChange(ctx.orgId, { machineId, mode: "change", partId: text(ctx.args?.part_id) || null }, ctx.userId);
    return started.ok ? { ok: true, summary: started.summary, data: { change_id: started.id, machine_id: machineId } } : started;
  });
}
