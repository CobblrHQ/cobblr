import { nameColour } from "@cobblr/platform-contract/colour";
import type { FilamentSourceOption } from "@cobblr/platform-contract/filament-sources";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../../db.js";
import { loadedSpoolsForMachine } from "../api/printing-profiles.js";
import { readTrays } from "./tray-reading.js";

export async function bambuSourceOptions(db: Kysely<DigifabDB>, orgId: string, connectionId: string, deviceId: string, machineId: string | null, raw?: unknown): Promise<FilamentSourceOption[]> {
  const stored = await db.selectFrom("digifab_tray_readings").selectAll().where("connection_id", "=", connectionId).where("serial", "=", deviceId).execute();
  const readings = new Map(stored.filter(row => row.source).map(row => [row.source!, { slot: row.slot, type: row.pending_since ? row.pending_type : row.tray_type, color: row.pending_since ? row.pending_color : row.tray_color, present: row.pending_since ? row.pending_present : row.present }]));
  for (const row of readTrays(raw)) readings.set(row.source, row);
  const loaded = machineId ? await loadedSpoolsForMachine(orgId, machineId) : [];
  const choices: FilamentSourceOption["choice"][] = [{ source: "external" }];
  for (let unit = 0; unit < 16; unit++) for (let tray = 0; tray < 4; tray++) choices.push({ source: "ams", unit, tray });
  return choices.map(choice => {
    const reading = readings.get(choice.source === "external" ? "ext" : `ams-${choice.unit}-${choice.tray}`);
    const spool = reading ? loaded.find(spool => spool.slot === reading.slot) : undefined;
    const color = reading?.color || spool?.color;
    return { choice, slot: reading?.slot ?? null, present: reading?.present ?? null, material: reading?.type || spool?.material || null, colour: color ? nameColour(color) : null, spool: spool ? { id: spool.spool.id, name: spool.spool.name } : null, grams_left: spool?.grams_left ?? null };
  });
}
