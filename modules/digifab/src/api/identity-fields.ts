// The machine fields a device link is found by, declared as identity fields
// (@cobblr/platform-contract/identity-fields): a machine's serial number and
// its local address. A page keeps them locked until a person unlocks one and
// confirms the change; the confirm and an update's result name the link that
// uses the old value ("P1P 2's Bambu link uses this serial"). Core never
// imports this module: it asks the registry.
import { platform } from "@cobblr/platform-contract";
import { registerIdentityFields, type IdentityFieldProvider } from "@cobblr/platform-contract/identity-fields";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { findMachine } from "../farm-records.js";

const norm = (v: string) => v.trim().toLowerCase();
const hostOnly = (v: string) => norm(v).replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "");

export interface LinkRow {
  connection_id: string;
  remote_device_id: string;
  machine_label: string | null;
}

/** The links that hold a machine by this value: a serial is a device id (a Bambu's), an address is what a device id is built from. */
export function linksHoldingValue(links: readonly LinkRow[], field: string, value: string): LinkRow[] {
  const want = field === "local_ip" ? hostOnly(value) : norm(value);
  if (!want) return [];
  return links.filter((l) => (field === "local_ip" ? norm(l.remote_device_id).includes(want) : norm(l.remote_device_id) === want));
}

const subjectOf = (l: LinkRow, connections: ReadonlyMap<string, string>) => `${l.machine_label?.trim() || "This machine"}'s ${connections.get(l.connection_id) ?? "device"} link`;

/** The sentence for a Bambu link whose device id is not the record's serial any more, or null. */
export function serialProblem(link: LinkRow, connectionType: string | undefined, serial: string): string | null {
  if (connectionType !== "bambu" || !link.remote_device_id) return null;
  if (norm(serial) === norm(link.remote_device_id)) return null;
  return serial.trim()
    ? `The serial number "${serial.trim()}" does not match its linked Bambu printer ("${link.remote_device_id}"). Put the serial back, or link it again.`
    : `The serial number is empty, but this machine is linked to the Bambu printer "${link.remote_device_id}". Put the serial back, or link it again.`;
}

/** What the provider reads, so a test can hand it a workspace without a database. */
export interface IdentityReads {
  links(orgId: string, machineId: string): Promise<LinkRow[]>;
  connections(orgId: string): Promise<{ id: string; label: string; type: string }[]>;
  serial(orgId: string, machineId: string): Promise<string | null>;
}

const platformReads: IdentityReads = {
  async links(orgId, machineId) {
    const db = (await platform().tenants.getDb(orgId)) as Kysely<DigifabDB>;
    return db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id", "machine_label"]).where("machine_id", "=", machineId).execute();
  },
  connections: (orgId) => platform().devices.connections().list(orgId),
  async serial(orgId, machineId) {
    const found = await findMachine(orgId, machineId);
    if (!found.ok) return null;
    return typeof found.record.fields.serial_number === "string" ? found.record.fields.serial_number : "";
  },
};

export function digifabIdentityProvider(reads: IdentityReads = platformReads): IdentityFieldProvider {
  return {
    id: "digifab:device-links",
    kind: "machines:machine",
    fields: ["serial_number", "local_ip"],
    nouns: { serial_number: "serial", local_ip: "address" },
    async dependents({ orgId, recordId, field, value }) {
      const held = linksHoldingValue(await reads.links(orgId, recordId), field, value);
      if (!held.length) return [];
      const labels = new Map((await reads.connections(orgId)).map((c) => [c.id, c.label]));
      return held.map((l) => ({ subject: subjectOf(l, labels) }));
    },
    async problems({ orgId, recordId }) {
      const links = await reads.links(orgId, recordId);
      if (!links.length) return [];
      const serial = await reads.serial(orgId, recordId);
      if (serial === null) return [];
      const types = new Map((await reads.connections(orgId)).map((c) => [c.id, c.type]));
      return links.flatMap((l) => serialProblem(l, types.get(l.connection_id), serial) ?? []);
    },
  };
}

export function registerDigifabIdentityFields(): void {
  registerIdentityFields(digifabIdentityProvider());
}
