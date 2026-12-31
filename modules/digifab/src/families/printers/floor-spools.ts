// The spools loaded on every printer of the floor, by slot, for the fleet read (an app's wall screen names the
// spool in each slot, #10298). Where each spool is placed is held for a few seconds, since every open screen polls
// the floor; what each spool is called is read as the person asking, so a record or a field hidden from them stays so.
import { platform, type EntityViewer } from "@cobblr/platform-contract";
import type { FloorSpool } from "../../core/families.js";
import { loadedOn } from "./loaded-spools.js";

const HOLD_MS = 10_000;
type Placed = { slot: string; partId: string; kind: string };
const held = new Map<string, { at: number; on: Placed[] }>();

/** Test only: forget where every spool was. */
export function forgetFloorSpools(): void {
  held.clear();
}

async function placedOn(orgId: string, machineId: string): Promise<Placed[]> {
  const key = `${orgId}:${machineId}`;
  const hit = held.get(key);
  if (hit && Date.now() - hit.at < HOLD_MS) return hit.on;
  const on = await loadedOn(orgId, machineId);
  held.set(key, { at: Date.now(), on });
  return on;
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export async function floorSpools(orgId: string, machineIds: readonly string[], viewer: EntityViewer): Promise<Map<string, FloorSpool[]>> {
  const out = new Map<string, FloorSpool[]>();
  const placed: Array<Placed & { machineId: string }> = [];
  for (const machineId of machineIds) for (const p of await placedOn(orgId, machineId)) placed.push({ ...p, machineId });
  if (!placed.length) return out;
  const spools = new Map((await platform().entities.lookupMany(orgId, placed.map((p) => ({ kind: p.kind, id: p.partId })), viewer)).map((s) => [s.id, s]));
  const kind = placed[0]!.kind;
  const links = await platform().pairings.findBySources({ orgId, sourceKind: kind, sourceIds: [...spools.keys()], targetKind: kind, relationshipKind: "instance-of" }).catch(() => []);
  const typeOf = new Map(links.map((l) => [l.sourceId, l.targetId]));
  const typeIds = [...new Set(typeOf.values())];
  const types = new Map((typeIds.length ? await platform().entities.lookupMany(orgId, typeIds.map((id) => ({ kind, id })), viewer) : []).map((t) => [t.id, t]));
  for (const p of placed) {
    const spool = spools.get(p.partId);
    if (!spool) continue;
    const type = types.get(typeOf.get(p.partId) ?? "")?.fields ?? {};
    // The spool's own word first; one it leaves empty is its type's.
    const said = [rec(spool.fields.metadata), spool.fields, rec(type.metadata), type];
    const word = (key: string) => said.reduce<string | null>((found, from) => found ?? text(from[key]), null);
    const stock = rec(spool.fields.stock);
    const list = out.get(p.machineId) ?? [];
    list.push({
      slot: p.slot, kind: p.kind, id: p.partId, name: spool.title, material: word("material"), color: word("color"),
      grams_left: stock.unit === "g" && typeof stock.remaining === "number" ? stock.remaining : null,
    });
    out.set(p.machineId, list);
  }
  return out;
}
