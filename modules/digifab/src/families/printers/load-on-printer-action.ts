// Load a spool on a printer (digifab:load-on-printer): the handler its manifest entry names. Wired in ./index.ts.
// The button on "which spool is it?" (families/printers/filament-follow.ts), and the
// assistant's way to say what is in a printer. Nothing is sent to the printer.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { purgeOnLoad } from "./purge-prime.js";
import { loadedOn, MACHINE_KIND } from "./loaded-spools.js";

const THING_KIND = "inventory:part";
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export function registerLoadOnPrinterAction(): void {
  platform().actions.registerHandler("digifab.load-on-printer", async (ctx) => {
    const machineId = ctx.entity?.id ?? text(ctx.args?.machine_id);
    const partId = text(ctx.args?.part_id);
    if (!machineId || !partId) return { ok: false, error: "Say which printer and which spool." };
    const machine = await platform().entities.lookup(ctx.orgId, MACHINE_KIND, machineId).catch(() => null);
    if (!machine) return { ok: false, error: "That printer is not there." };
    const spool = await platform().entities.lookup(ctx.orgId, THING_KIND, partId).catch(() => null);
    if (!spool) return { ok: false, error: "That is not something kept in a collection, so it cannot be loaded." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const slots = (await db.selectFrom("digifab_machine_slots").select("slots").where("machine_id", "=", machineId).executeTakeFirst())?.slots ?? 1;
    const here = await loadedOn(ctx.orgId, machineId);
    const slot = text(ctx.args?.slot) || here.find((l) => l.partId === partId)?.slot
      || Array.from({ length: slots }, (_, i) => String(i + 1)).find((s) => !here.some((l) => l.slot === s)) || "1";
    if (!/^\d{1,2}$/.test(slot)) return { ok: false, error: "A slot is a number." };
    if (Number(slot) > slots) return { ok: false, error: `${machine.title} has ${slots} slot${slots === 1 ? "" : "s"}.` };
    if (here.some((l) => l.partId === partId && l.slot === slot)) return { ok: true, summary: `${spool.title} is already in slot ${slot} of ${machine.title}.` };
    try {
      const done = await platform().placement.place({
        orgId: ctx.orgId, containee: { kind: THING_KIND, id: partId }, container: { kind: MACHINE_KIND, id: machineId },
        slot, oneToASlot: true, placedBy: ctx.userId ?? null, via: "loaded on a printer",
      });
      await purgeOnLoad(db, ctx.orgId, machineId, partId, slot);
      const back = done?.displaced?.length ?? 0;
      return { ok: true, summary: `${spool.title} is in slot ${slot} of ${machine.title}${back ? `; what was there went back to its shelf` : ""}.`, data: { machine_id: machineId, part_id: partId, slot } };
    } catch (e) {
      return { ok: false, error: (e as Error).message.replace(/^placement:\s*/, "") };
    }
  });
}
