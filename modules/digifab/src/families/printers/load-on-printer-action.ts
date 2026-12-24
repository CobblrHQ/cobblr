// Load a spool on a printer (digifab:load-on-printer): the handler its manifest entry names. Wired in ./index.ts.
// The answer to "Which spool is on <printer> slot <n>?" (the page the card opens,
// families/printers/filament-follow.ts), the Loaded panel's way to say it, and the
// assistant's way to say what is in a printer. Nothing is sent to the printer.
//
// It is one act with its own Undo, the same one the assistant gets from
// core-placement:place: the spool goes back where it was, what it displaced goes
// back into the slot, and a recount said with it is put back. The amount left
// goes through inventory:set-stock, the one stock path, never a second writer.
import { platform, type ActionUndoStep } from "@cobblr/platform-contract";
import { normaliseActionResult } from "@cobblr/platform-contract/action-result";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { purgeOnLoad } from "./purge-prime.js";
import { loadedOn, MACHINE_KIND } from "./loaded-spools.js";
import { recordAnswer } from "./slot-questions.js";

const THING_KIND = "inventory:part";
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** How full a spool is, said the way a person says it. */
export const LEFT_FRACTIONS: Record<string, number> = { full: 1, three_quarters: 0.75, half: 0.5, a_quarter: 0.25, quarter: 0.25, empty: 0 };
export const LEFT_WORDS = "full, three_quarters, half or a_quarter";

const GRAMS_PER: Record<string, number> = { g: 1, kg: 1000, oz: 28.3495, lb: 453.592 };

/** Grams, said in the spool's own unit; null when the unit has no weight (a count). */
export function inSpoolUnit(grams: number, unit: string | null): number | null {
  const per = GRAMS_PER[(unit ?? "g").toLowerCase()];
  if (!per) return null;
  return Math.round((grams / per) * 1000) / 1000;
}

/** What a full spool weighs, from the spool, else its filament type. */
export async function fullGramsOf(orgId: string, spool: { id: string; fields?: Record<string, unknown> }): Promise<number | null> {
  const own = (f: Record<string, unknown>) => {
    const n = Number(f.initial_g ?? rec(f.metadata).initial_g);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const mine = own(spool.fields ?? {});
  if (mine) return mine;
  const links = await platform().pairings.findBySources({ orgId, sourceKind: THING_KIND, sourceIds: [spool.id], targetKind: THING_KIND, relationshipKind: "instance-of" }).catch(() => []);
  const typeId = links[0]?.targetId;
  if (!typeId) return null;
  const type = await platform().entities.lookup(orgId, THING_KIND, typeId).catch(() => null);
  return type ? own(type.fields ?? {}) : null;
}

/** The grams a person's answer to "how much is left?" means. */
export function gramsLeft(left: unknown, leftG: unknown, full: number | null): { grams: number } | { error: string } | null {
  const n = Number(leftG);
  if (leftG != null && leftG !== "" && Number.isFinite(n)) return n >= 0 ? { grams: n } : { error: "Grams left cannot be below zero." };
  const word = text(left).toLowerCase().replace(/[\s-]+/g, "_");
  if (!word) return null;
  const f = LEFT_FRACTIONS[word];
  if (f === undefined) return { error: `Say how much is left as ${LEFT_WORDS}, or a number of grams.` };
  if (full == null) return { error: "Cobblr does not know what a full spool of this weighs, so say the grams left instead." };
  return { grams: Math.round(full * f * 10) / 10 };
}

/** The steps that put a load back: the spool where it was, what it displaced in its slot again, a recount undone. */
export function undoOfLoad(result: unknown): ActionUndoStep[] | null {
  const r = rec(result);
  if (r.ok !== true || r.skipped) return null;
  const part = rec(r.placed);
  const machine = rec(r.machine);
  if (typeof part.id !== "string" || typeof machine.id !== "string" || typeof r.slot !== "string") return null;
  const was = rec(r.was);
  const on = { entity_kind: THING_KIND, entity_id: part.id };
  const steps: ActionUndoStep[] = [];
  if (r.moved === true) {
    steps.push(typeof was.kind === "string" && typeof was.id === "string"
      ? { action_id: "core-placement:place", args: { container_kind: was.kind, container_id: was.id, ...(typeof was.slot === "string" ? { slot: was.slot } : {}) }, ...on }
      : { action_id: "core-placement:remove", args: {}, ...on });
  }
  for (const d of r.moved === true && Array.isArray(r.displaced) ? (r.displaced as Array<Record<string, unknown>>) : []) {
    if (typeof d.id !== "string") continue;
    steps.push({ action_id: "core-placement:place", args: { container_kind: MACHINE_KIND, container_id: machine.id, slot: r.slot }, entity_kind: typeof d.kind === "string" ? d.kind : THING_KIND, entity_id: d.id });
  }
  const recount = rec(r.recount);
  if (typeof recount.was_qty === "number") steps.push({ action_id: "inventory:set-stock", args: { partId: part.id, qty: recount.was_qty, reason: "Undone: spool loaded on a printer" }, ...on });
  return steps.length ? steps : null;
}

export function registerLoadOnPrinterAction(): void {
  platform().actions.registerUndo("digifab.load-on-printer", (result) => undoOfLoad(result));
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

    // How much is left, decided before anything moves: a refusal changes nothing.
    const wantsLeft = text(ctx.args?.left) !== "" || (ctx.args?.left_g != null && ctx.args?.left_g !== "");
    const unit = typeof spool.fields?.unit === "string" ? spool.fields.unit : null;
    const asked = wantsLeft ? gramsLeft(ctx.args?.left, ctx.args?.left_g, await fullGramsOf(ctx.orgId, spool)) : null;
    if (asked && "error" in asked) return { ok: false, error: asked.error };
    const qty = asked ? inSpoolUnit(asked.grams, unit) : null;
    if (asked && qty == null) return { ok: false, error: `${spool.title} is counted in ${unit}, not by weight, so its grams cannot be set. Load it without an amount.` };
    const qtyBefore = Number(spool.fields?.qty);

    const was = await platform().placement.containerOf({ orgId: ctx.orgId, containee: { kind: THING_KIND, id: partId } }).catch(() => null);
    const already = here.some((l) => l.partId === partId && l.slot === slot);
    let displaced: Array<{ kind: string; id: string }> = [];
    if (!already) {
      try {
        const done = await platform().placement.place({
          orgId: ctx.orgId, containee: { kind: THING_KIND, id: partId }, container: { kind: MACHINE_KIND, id: machineId },
          slot, oneToASlot: true, placedBy: ctx.userId ?? null, via: "loaded on a printer",
        });
        displaced = (done?.displaced ?? []).map((d) => ({ kind: d.kind, id: d.id }));
        await purgeOnLoad(db, ctx.orgId, machineId, partId, slot);
      } catch (e) {
        return { ok: false, error: (e as Error).message.replace(/^placement:\s*/, "") };
      }
    }
    // A person's word that this is what is on the slot: the printer's colour setting no longer unloads it.
    await recordAnswer(db, machineId, slot, partId).catch(() => {});

    let recount: { was_qty: number; qty: number } | { skipped: string } | null = null;
    if (asked && qty != null) {
      const set = normaliseActionResult(await platform().actions.invoke("inventory:set-stock", {
        orgId: ctx.orgId, userId: ctx.userId ?? null, entity: { kind: THING_KIND, id: partId },
        args: { partId, qty, reason: `Counted when loaded on ${machine.title}` },
        event: { name: "digifab.filament.counted", payload: { slot }, actor: { user_id: ctx.userId ?? null, display_name: null, auth_method: ctx.userId ? "session" : "system" }, timestamp: new Date().toISOString(), trigger_type: "user-invoked" },
      }), "inventory:set-stock");
      recount = set.ok ? { was_qty: Number.isFinite(qtyBefore) ? qtyBefore : 0, qty } : { skipped: set.error ?? "The count was not saved." };
    }

    const left = recount && "qty" in recount ? ` ${spool.title} has ${asked && "grams" in asked ? `${Math.round(asked.grams)} g` : ""} left.` : "";
    const slip = recount && "skipped" in recount ? ` The amount was not saved: ${recount.skipped}` : "";
    const base = already ? `${spool.title} is already in slot ${slot} of ${machine.title}.` : `${spool.title} is in slot ${slot} of ${machine.title}${displaced.length ? `; what was there went back to its shelf` : ""}.`;
    return {
      ok: true,
      summary: `${base}${left}${slip}`,
      data: { machine_id: machineId, part_id: partId, slot },
      slot,
      machine: { kind: MACHINE_KIND, id: machineId },
      placed: { kind: THING_KIND, id: partId },
      moved: !already,
      was: already || !was ? null : { kind: was.kind, id: was.id, ...(was.id === machineId ? { slot: here.find((l) => l.partId === partId)?.slot } : {}) },
      displaced,
      recount,
    };
  });
}
