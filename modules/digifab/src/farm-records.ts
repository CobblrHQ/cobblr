// The machine records the farm can be asked about: every machine in the
// workspace, whichever collection it lives in (3D printers, the shop's
// machines), read once for the floor's "Not on the floor yet" and for the
// assistant's add and link.
import type { Kysely } from "kysely";
import { platform, SYSTEM_VIEWER, type EntityViewer } from "@cobblr/platform-contract";
import type { DigifabDB } from "./db.js";
import { addressDrifts, isKnown3dPrinter, notOnTheFloor, type AddressDrift, type MachineRecord, type NotOnFloorPrinter } from "./farm-connect.js";
import { readEdgeConfig } from "./bridge-identity.js";

// SYSTEM-READ: the add and link actions decide which record a name or serial means from every machine, whatever fields their caller may read; the floor passes its viewer, so what it shows stays projected.
export async function machineRecords(orgId: string, viewer: EntityViewer = SYSTEM_VIEWER): Promise<MachineRecord[]> {
  const out: MachineRecord[] = [];
  try {
    const kinds = await platform().entities.listKindsForOrg(orgId);
    for (const k of kinds) {
      const base = k.instance_name ? await platform().entities.baseKindOf(orgId, k.id) : k.id;
      if (base !== "machines:machine") continue;
      const page = await platform().entities.listAll(orgId, k.id, {}, viewer);
      for (const r of page.items) out.push({ id: r.id, kind: k.id, name: r.title, fields: r.fields, retired: r.retired, instance: k.instance_name ?? null });
    }
  } catch {
    // No machines module in this workspace, or it cannot be read: nothing to offer.
  }
  return out;
}

export async function known3dPrinterIds(orgId: string): Promise<Set<string>> {
  return new Set((await machineRecords(orgId)).filter(isKnown3dPrinter).map((r) => r.id));
}

export async function printersNotOnTheFloor(db: Kysely<DigifabDB>, orgId: string, viewer: EntityViewer): Promise<NotOnFloorPrinter[]> {
  const [records, links] = await Promise.all([machineRecords(orgId, viewer), db.selectFrom("digifab_device_links").select("machine_id").execute()]);
  return notOnTheFloor(records, new Set(links.map((l) => l.machine_id)));
}

/** The one machine record a person or assistant means, by id or by name. */
export async function findMachine(orgId: string, ref: string): Promise<{ ok: true; record: MachineRecord } | { ok: false; message: string }> {
  const all = await machineRecords(orgId);
  const want = ref.trim().toLowerCase();
  const hit = all.filter((r) => r.id === ref.trim() || r.name.toLowerCase() === want);
  if (hit.length === 1) return { ok: true, record: hit[0]! };
  if (hit.length > 1) return { ok: false, message: `More than one machine is called "${ref}". Use its id: ${hit.map((r) => `${r.name} ${r.id}`).join("; ")}.` };
  const near = all.filter((r) => r.name.toLowerCase().includes(want)).slice(0, 5);
  return { ok: false, message: near.length ? `No machine called "${ref}". Did you mean ${near.map((r) => r.name).join(", ")}?` : `No machine called "${ref}".` };
}

/** Linked printers whose record names one address and whose connection goes to another (#9997). */
export async function printersAtAnotherAddress(db: Kysely<DigifabDB>, orgId: string, viewer: EntityViewer): Promise<AddressDrift[]> {
  const [records, links] = await Promise.all([machineRecords(orgId, viewer), db.selectFrom("digifab_device_links").select(["connection_id", "machine_id"]).execute()]);
  const store = platform().devices.connections();
  const hosts = new Map<string, { label: string; host: string }>();
  for (const id of new Set(links.map((l) => l.connection_id))) {
    const pub = await store.get(orgId, id).catch(() => null);
    if (!pub || pub.type !== "edge_adapter") continue;
    const edge = await readEdgeConfig(orgId, id).catch(() => ({} as Record<string, unknown>));
    if (typeof edge.host === "string" && edge.host) hosts.set(id, { label: pub.label, host: edge.host });
  }
  return addressDrifts(links, hosts, records);
}
