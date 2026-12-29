import { ReviewRequired } from "../drivers/job-review.js";
import { FilamentSourcesSchema } from "@cobblr/platform-contract/filament-sources";
// Print a file from a Bambu printer's card (digifab:print-from-card): the handler its manifest entry names. Wired in ./index.ts.
// Starts a file already on the printer's card over the Bambu cloud. The driver
// decides: only a printer whose firmware is before Bambu's lock, and only when
// it is not busy. The action is declared `physical`, so every door asks a person first,
// except an assistant the workspace owner switched on, which sends the owner's words
// (api/src/platform/assistant-start.ts); every refusal below runs for it unchanged.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import type { MachineDriver, RemoteDevice } from "../drivers/types.js";
import { buildDriver } from "./connections.js";
import { machineHoldRefusal } from "../core/holds.js";
import { machineProblemRefusal } from "../machine-problem-gate.js";
import { clearedSinceLastEnd, startCardPrintThroughGate } from "../bed-state.js";
import { CHECK_PRINTER_NOTE } from "../start-outcome.js";
import { personMarksBedClear } from "../bed-person.js";
import { freshReadingOf } from "./bed-actions.js";
import { devicesOf } from "./link-device-action.js";
import { unwatchedOnStart } from "../core/families.js";

type Dev = Pick<RemoteDevice, "id" | "name">;

/** The one printer a name or serial means, or the sentence for why not. Pure. */
export function pickBambuDevice(devices: Dev[], ref: string): { ok: true; device: Dev } | { ok: false; message: string } {
  const r = ref.trim().toLowerCase();
  if (!r) return { ok: false, message: "Say which printer (its name or serial number)." };
  const found = devices.filter((d) => d.id.toLowerCase() === r || d.name.toLowerCase() === r);
  if (found.length === 1) return { ok: true, device: found[0]! };
  if (found.length > 1) return { ok: false, message: `More than one printer is called "${ref}": ${found.map((d) => d.id).join(", ")}. Use the serial number.` };
  return { ok: false, message: `No printer called "${ref}" on that connection. It lists: ${devices.map((d) => d.name).join(", ") || "none"}.` };
}

export function registerPrintFromCardAction(): void {
  platform().actions.registerHandler("digifab.print-from-card", async (ctx) => {
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const sources = FilamentSourcesSchema.safeParse(ctx.args?.filament_sources ?? []);
    if (!sources.success) return { ok: false, error: sources.error.issues[0]?.message ?? "Choose valid filament sources." };
    const file = text(ctx.args?.file);
    const connectionArg = text(ctx.args?.connection);
    const deviceArg = text(ctx.args?.device);
    if (!file) return { ok: false, error: "Say which file on the printer's card to print (file)." };
    const db = (await platform().tenants.getDb(ctx.orgId)) as Kysely<DigifabDB>;
    const conns = (await platform().devices.connections().list(ctx.orgId)).filter((c) => c.type === "bambu" && c.enabled !== false);
    const wanted = connectionArg.toLowerCase();
    const matches = wanted ? conns.filter((c) => c.id === connectionArg || c.label.toLowerCase() === wanted) : conns;
    if (matches.length !== 1) {
      return { ok: false, error: matches.length ? `Name the Bambu connection: ${matches.map((c) => c.label).join(", ")}.` : "This workspace has no Bambu connection." };
    }
    const connection = matches[0]!;
    const seen = await devicesOf(db, ctx.orgId, connection.id);
    if (!seen.ok) return { ok: false, error: `Could not read ${connection.label}'s printers: ${seen.message}` };
    const picked = pickBambuDevice(seen.devices, deviceArg);
    if (!picked.ok) return { ok: false, error: picked.message };
    const row = await platform().devices.connections().getInternal(ctx.orgId, connection.id);
    if (!row) return { ok: false, error: "The connection is not there." };
    const driver: MachineDriver = await buildDriver(db, ctx.orgId, row);
    const held = await machineHoldRefusal(db, connection.id, picked.device.id);
    if (held) return { ok: false, error: held };
    const knowing = { despite_problem: ctx.args?.despite_problem === true, userId: ctx.userId ?? null };
    const checkProblem = () => machineProblemRefusal(db, ctx.orgId, { connection_id: connection.id, target_device: picked.device.id }, `started the file ${file} from its card`, knowing);
    const problem = await checkProblem();
    if (problem) return { ok: false, error: problem };
    const key = { connectionId: connection.id, deviceId: picked.device.id };
    // bed_clear is a person saying the bed is clear: it moves the bed to Clear (a person, via the assistant), then the start gate decides.
    // A refusal that is ONLY about the bed, to an assistant, says so in its data: the platform holds the start
    // for the person with one card (Is the bed clear?) instead of leaving the assistant at a dead end (#10009).
    const forTheBed = (error: string) => ({
      ok: false as const,
      error,
      ...(ctx.byAssistant ? { data: { held_for_bed: true, connection: connection.id, connection_label: connection.label, device: picked.device.id, printer: picked.device.name, file } } : {}),
    });
    if (ctx.args?.bed_clear === true) {
      const said = await personMarksBedClear(db, key, { userId: ctx.userId, byAssistant: !!ctx.byAssistant, fresh: freshReadingOf(db, ctx.orgId, key) });
      if (!said.ok) return said.code === "bed_printing" ? forTheBed(said.message) : { ok: false, error: said.message };
    }
    const bedClear = ctx.args?.bed_clear === true || await clearedSinceLastEnd(db, key);
    const sent = await startCardPrintThroughGate(db, key, file, async () => {
      const refusal = await checkProblem();
      if (refusal) throw new ReviewRequired(refusal);
      return driver.printFile!(picked.device.id, file, { bedClear, filament_sources: sources.data });
    }, ctx.userId);
    if (!sent.ok && sent.code === "start_unknown") return { ok: false, error: `${CHECK_PRINTER_NOTE} The bed stays marked as printing until you say which.` };
    if (!sent.ok && sent.code === "bed_not_clear") return forTheBed(sent.message);
    if (!sent.ok) return { ok: false, error: sent.result.detail ?? "The start was not sent." };
    // A print nobody watches says so, in the answer and in the notice that follows it (#10032).
    const unwatched = await unwatchedOnStart(db, ctx.orgId, connection.id, picked.device.id);
    return { ok: true, summary: `${sent.result.detail} (${picked.device.name} on ${connection.label})${unwatched ? ` ${unwatched}` : ""}`, data: { connection: connection.id, connection_label: connection.label, device: picked.device.id, printer: picked.device.name, file, ...(unwatched ? { unwatched } : {}) } };
  });
}
