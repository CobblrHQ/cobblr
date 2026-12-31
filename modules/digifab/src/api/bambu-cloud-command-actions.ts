// Heater, filament and AMS actions for a Bambu printer on a cloud connection
// (digifab:set-nozzle-temperature, set-bed-temperature, load-material,
// unload-material, material-change-answer): the handlers their manifest entries name.
// Wired in ./index.ts.
//
// Each is `physical`, so every door asks a person first, and none is on the
// owner's switch (OWNER_MAY_ALLOW is the start of a print only). What may be
// sent, and the exact payloads, are in families/printers/bambu/bambu-cloud-commands.ts.
import { platform } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import type { CommandResult } from "../drivers/types.js";
import { buildDriver } from "./connections.js";
import { machineHoldRefusal } from "../core/holds.js";
import { devicesOf } from "./link-device-action.js";
import { pickBambuDevice } from "./print-from-card-action.js";
import type { CloudCommand } from "../drivers/types.js";
import { askFilamentGuide, type FilamentAsk } from "../print-seams.js";

type Args = Record<string, unknown> | undefined;
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
/** A number said as a number or as text; undefined when it was not said, NaN when it is not one. */
const numberOf = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  return typeof v === "number" ? v : Number(String(v).trim());
};

interface Cloud { sendCloudCommand(deviceId: string, command: CloudCommand): Promise<CommandResult> }
const isCloud = (d: unknown): d is Cloud => typeof (d as Cloud | null)?.sendCloudCommand === "function";

type Built = { ok: true; command: CloudCommand; says: (printer: string) => string } | { ok: false; error: string };

const required = (n: number | undefined, what: string): string | null => (n === undefined || Number.isNaN(n) ? `Say the ${what} as a number of degrees C.` : null);

const COMMANDS: Record<string, (a: Args) => Built> = {
  "digifab.set-nozzle-temperature": (a) => {
    const v = numberOf(a?.temperature);
    const bad = required(v, "nozzle temperature (temperature)");
    return bad ? { ok: false, error: bad } : { ok: true, command: { kind: "nozzle_temp", value: v! }, says: (p) => `Nozzle target of ${p} set to ${v} C` };
  },
  "digifab.set-bed-temperature": (a) => {
    const v = numberOf(a?.temperature);
    const bad = required(v, "bed temperature (temperature)");
    return bad ? { ok: false, error: bad } : { ok: true, command: { kind: "bed_temp", value: v! }, says: (p) => `Bed target of ${p} set to ${v} C` };
  },
  "digifab.load-material": (a) => {
    const tray = numberOf(a?.tray);
    const temperature = numberOf(a?.temperature);
    if (Number.isNaN(tray) || Number.isNaN(temperature)) return { ok: false, error: "tray and temperature are numbers." };
    return { ok: true, command: { kind: "load_filament", ...(tray !== undefined ? { tray } : {}), ...(temperature !== undefined ? { temperature } : {}) }, says: (p) => `Filament load sent to ${p}` };
  },
  "digifab.unload-material": (a) => {
    const temperature = numberOf(a?.temperature);
    if (Number.isNaN(temperature)) return { ok: false, error: "temperature is a number of degrees C." };
    return { ok: true, command: { kind: "unload_filament", ...(temperature !== undefined ? { temperature } : {}) }, says: (p) => `Filament unload sent to ${p}` };
  },
  "digifab.material-change-answer": (a) => {
    const answer = text(a?.answer).toLowerCase();
    if (answer !== "done" && answer !== "retry") return { ok: false, error: 'Say answer: "done" (the filament is in) or "retry" (try the change again).' };
    return { ok: true, command: { kind: "filament_answer", answer }, says: (p) => `Filament change answered "${answer}" on ${p}` };
  },
};

/** The outside spool holder, as a tray number (bambu-cloud-commands.ts EXTERNAL_SPOOL). */
const OUTSIDE_HOLDER = 254;

/** The part of a filament command the printers family may guide; an AMS tray changes its own filament. */
function filamentAsk(c: CloudCommand): Pick<FilamentAsk, "kind" | "temperature" | "answer"> | null {
  if (c.kind === "load_filament") return c.tray === undefined || c.tray === OUTSIDE_HOLDER ? { kind: "load", temperature: c.temperature } : null;
  if (c.kind === "unload_filament") return { kind: "unload", temperature: c.temperature };
  if (c.kind === "filament_answer") return { kind: "answer", answer: c.answer };
  return null;
}

export function registerBambuCloudCommandActions(): void {
  for (const [key, build] of Object.entries(COMMANDS)) {
    platform().actions.registerHandler(key, async (ctx) => {
      const built = build(ctx.args);
      if (!built.ok) return { ok: false, error: built.error };
      const connectionArg = text(ctx.args?.connection);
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
      const picked = pickBambuDevice(seen.devices, text(ctx.args?.device));
      if (!picked.ok) return { ok: false, error: picked.message };
      const row = await platform().devices.connections().getInternal(ctx.orgId, connection.id);
      if (!row) return { ok: false, error: "The connection is not there." };
      const driver = await buildDriver(db, ctx.orgId, row);
      if (!isCloud(driver)) return { ok: false, error: `${connection.label} is not on the Bambu cloud, so Cobblr cannot send this from here.` };
      const held = await machineHoldRefusal(db, connection.id, picked.device.id);
      if (held) return { ok: false, error: held };
      const ask = filamentAsk(built.command);
      const guided = ask ? await askFilamentGuide({ ...ask, orgId: ctx.orgId, userId: ctx.userId, connectionId: connection.id, deviceId: picked.device.id }) : null;
      if (guided && "ok" in guided) {
        return guided.ok ? { ok: true, summary: guided.summary, data: { connection: connection.id, device: picked.device.id, printer: picked.device.name } } : { ok: false, error: guided.error };
      }
      const command = guided && (built.command.kind === "load_filament" || built.command.kind === "unload_filament") ? { ...built.command, temperature: guided.temperature } : built.command;
      const sent = await driver.sendCloudCommand(picked.device.id, command);
      if (!sent.ok) return { ok: false, error: sent.detail ?? "Nothing was sent." };
      return { ok: true, summary: `${built.says(picked.device.name)} (${connection.label}). ${sent.detail ?? ""}`.trim(), data: { connection: connection.id, device: picked.device.id, printer: picked.device.name } };
    });
  }
}
