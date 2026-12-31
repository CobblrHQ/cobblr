// What colour is on each printer, for a screen read from across the room
// (#10292): what the printer's own trays say, and for one with no trays that
// speak, the spool a person placed on it. Asked for with `?loaded=1` on the
// floor read, in a few batched reads for the whole floor.
import type { Kysely } from "kysely";
import { platform } from "@cobblr/platform-contract";
import { nameColour, parseColour } from "@cobblr/platform-contract/colour";
import type { DigifabDB } from "./db.js";

export interface LoadedColour {
  slot: string;
  /** "#rrggbb", or null when only words are known. */
  color: string | null;
  label: string;
}

interface Link {
  connection_id: string;
  remote_device_id: string;
  machine_id: string;
}

const MACHINE = "machines:machine";
const THING = "inventory:part";

function colourOf(slot: string, colour: string | null, material: string | null): LoadedColour | null {
  const name = nameColour(colour);
  const label = [material, name].filter(Boolean).join(" ");
  if (!label) return null;
  return { slot, color: parseColour(colour)?.colours[0]?.slice(0, 7) ?? null, label };
}

const bySlot = (a: LoadedColour, b: LoadedColour) => Number(a.slot) - Number(b.slot) || a.slot.localeCompare(b.slot);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** By `<connection>:<device>`, first slot first. */
export async function loadedColours(orgId: string, db: Kysely<DigifabDB>, links: readonly Link[]): Promise<Map<string, LoadedColour[]>> {
  const out = new Map<string, LoadedColour[]>();
  const add = (key: string, c: LoadedColour | null) => {
    if (c) out.set(key, [...(out.get(key) ?? []), c]);
  };
  const trays = await db.selectFrom("digifab_tray_readings").select(["connection_id", "serial", "slot", "tray_type", "tray_color", "present"]).execute();
  const speaks = new Set<string>();
  for (const t of trays) {
    const key = `${t.connection_id}:${t.serial}`;
    speaks.add(key);
    if (t.tray_type || t.present) add(key, colourOf(t.slot, t.tray_color, t.tray_type));
  }
  const silent = links.filter((l) => !speaks.has(`${l.connection_id}:${l.remote_device_id}`));
  if (silent.length) {
    const placed = (await platform().placement.snapshot({ orgId, refs: silent.map((l) => ({ kind: MACHINE, id: l.machine_id })) }))
      .filter((p) => p.container.kind === MACHINE && p.containee.kind === THING && !!p.slot?.trim());
    const ids = [...new Set(placed.map((p) => p.containee.id))];
    if (ids.length) {
      const spools = new Map((await platform().entities.lookupMany(orgId, ids.map((id) => ({ kind: THING, id })))).map((s) => [s.id, s]));
      // A counted spool keeps its colour on the type it is one of.
      const typeOf = new Map((await platform().pairings.findBySources({ orgId, sourceKind: THING, sourceIds: ids, targetKind: THING, relationshipKind: "instance-of" })).map((l) => [l.sourceId, l.targetId]));
      const typeIds = [...new Set(typeOf.values())];
      const types = new Map((typeIds.length ? await platform().entities.lookupMany(orgId, typeIds.map((id) => ({ kind: THING, id }))) : []).map((t) => [t.id, t]));
      for (const l of silent) {
        for (const p of placed.filter((x) => x.container.id === l.machine_id)) {
          const own = spools.get(p.containee.id)?.fields ?? {};
          const type = types.get(typeOf.get(p.containee.id) ?? "")?.fields ?? {};
          // An empty field on the spool is not a colour: its type's stands.
          const said = [rec(own.metadata), rec(own), rec(type.metadata), rec(type)];
          const first = (key: string) => said.map((f) => text(f[key])).find((v) => v !== null) ?? null;
          add(`${l.connection_id}:${l.remote_device_id}`, colourOf(p.slot!.trim(), first("color"), first("material")));
        }
      }
    }
  }
  for (const list of out.values()) list.sort(bySlot);
  return out;
}
