// Putting a printer record on the farm: which records are not there yet, and the
// one way a connection to a networked printer is added and linked to its record.
//
// The app's Connect, POST /connections (through createMachineConnection) and the
// assistant's digifab:add-connection all start from the same table of kinds, so
// "a Duet is a RepRapFirmware machine behind the bridge" is said once. A kind
// that needs a password, key or access code is never taken here: the assistant
// is sent to the page that asks for it.

export interface ConnectKind {
  key: string;
  /** What a person calls it. */
  label: string;
  /** The bridge's driver key (config.driver) for this kind. */
  driver: string;
  /** Extra bridge config this kind always carries. */
  config?: Record<string, string>;
  /** What the machine needs that only the app may ask for, or null. */
  secret: string | null;
}

export const CONNECT_KINDS: ConnectKind[] = [
  { key: "duet", label: "RepRapFirmware (Duet)", driver: "duet", secret: null },
  { key: "moonraker", label: "Klipper (Moonraker)", driver: "moonraker", secret: null },
  { key: "snapmaker-u1", label: "Snapmaker U1", driver: "moonraker", config: { profile: "snapmaker-u1" }, secret: null },
  { key: "sdcp", label: "Resin printer (Elegoo / SDCP)", driver: "sdcp", secret: null },
  { key: "prusalink", label: "Prusa (PrusaLink)", driver: "prusalink", secret: "the PrusaLink API key" },
  { key: "octoprint", label: "OctoPrint", driver: "octoprint", secret: "the OctoPrint application API key" },
  { key: "bambu", label: "Bambu Lab (LAN)", driver: "bambu", secret: "the printer's LAN access code" },
];

/** The id the edge bridge gives a printer's device, which is a rule of each bridge
 *  driver (edge-bridge src/drivers/*): a Duet is "duet", PrusaLink "prusalink", a
 *  Klipper or Snapmaker U1 machine its configured host, a Bambu its serial.
 *  Null for a kind whose rule is not known, which is then linked only once the
 *  bridge names it. */
export function bridgeDeviceId(kind: string | null | undefined, host: string, serial?: string | null): string | null {
  switch (kind) {
    case "duet": return "duet";
    case "prusalink": return "prusalink";
    case "moonraker":
    case "snapmaker-u1": return host || null;
    case "bambu": return serial?.trim() || null;
    default: return null;
  }
}

export const connectKind = (key: string | null | undefined) => CONNECT_KINDS.find((k) => k.key === key) ?? null;

/** The link to the page that adds this connection and asks for what it needs.
 *  The page opens Connect prefilled from these. */
export function appConnectPath(p: { kind?: string | null; name?: string | null; host?: string | null; machine?: string | null; bridge?: string | null }): string {
  const q = new URLSearchParams();
  if (p.kind) q.set("connect", p.kind);
  else q.set("connect", "");
  if (p.name) q.set("name", p.name);
  if (p.host) q.set("host", p.host);
  if (p.machine) q.set("machine", p.machine);
  if (p.bridge) q.set("bridge", p.bridge);
  return `/configuration/digifab?${q.toString()}`;
}

/** A machine record as far as the farm cares. */
export interface MachineRecord {
  id: string;
  /** The kind it lives under (an instance kind such as 3d-printers:item). */
  kind: string;
  name: string;
  fields: Record<string, unknown>;
  retired?: boolean;
  /** The workspace's own collection it belongs to, e.g. 3d-printers. */
  instance?: string | null;
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
/** A field the record keeps, whether it is a column or a workspace's custom field. */
export function recordField(r: Pick<MachineRecord, "fields">, name: string): string {
  const direct = text(r.fields[name]);
  if (direct) return direct;
  const meta = r.fields.metadata;
  return meta && typeof meta === "object" ? text((meta as Record<string, unknown>)[name]) : "";
}

/** What kind of connection a printer record asks for, from how it describes
 *  itself: its kind, mainboard, firmware and maker. Null when it says nothing. */
export function connectKindOf(r: Pick<MachineRecord, "fields">): string | null {
  const field = (f: string) => recordField(r, f).toLowerCase();
  const kindFrom = (said: string): string | null => {
    if (/duet|rrf|reprap/.test(said)) return "duet";
    if (/snapmaker u1/.test(said)) return "snapmaker-u1";
    if (/klipper|moonraker|mainsail|fluidd|voron/.test(said)) return "moonraker";
    if (/octoprint/.test(said)) return "octoprint";
    if (/prusa/.test(said)) return "prusalink";
    if (/bambu/.test(said)) return "bambu";
    return null;
  };
  const firmware = field("firmware");
  if (firmware) {
    const fromFirmware = kindFrom(firmware);
    if (fromFirmware) return fromFirmware;
  }
  return kindFrom(["printer_kind", "board", "firmware", "manufacturer", "type"].map(field).join(" | "));
}

/** The address a record keeps for its printer: an IP or hostname, never a URL. */
export function hostOf(r: Pick<MachineRecord, "fields">): string {
  return recordField(r, "local_ip").replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
}

export interface NotOnFloorPrinter {
  machine_id: string;
  name: string;
  /** The connection kind its record points at, or null when it does not say. */
  kind: string | null;
  kind_label: string | null;
  host: string;
  /** Set when the app must ask for something before it can connect (a key, a code). */
  needs: string | null;
  /** The page that connects it, prefilled from the record. */
  connect_path: string;
  /** The id its bridge will give the device, so Connect can link it while the bridge is down. */
  device_id: string | null;
}

const isPrinterRecord = (r: MachineRecord) =>
  r.instance === "3d-printers" || /^3d-printers:/.test(r.kind) || !!recordField(r, "printer_kind") || /print/i.test(recordField(r, "family") + " " + recordField(r, "type"));

/** The stock collections whose machines are not 3D printers, whatever a field on one says. */
const NOT_PRINTER_COLLECTIONS = new Set(["laser-cutters", "cnc-machines", "assembly-machines", "robot-arms"]);

/** A machine Cobblr KNOWS is a 3D printer: filed in 3D printers, or elsewhere with a printer kind set. Stricter than the
 *  guess below, which only offers a connection: this one lets a slicer start it. */
export function isKnown3dPrinter(r: MachineRecord): boolean {
  if (r.instance === "3d-printers" || /^3d-printers:/.test(r.kind)) return true;
  if (r.instance && NOT_PRINTER_COLLECTIONS.has(r.instance)) return false;
  return !!recordField(r, "printer_kind");
}

/** A printer record that looks like it is on a network and is not on the farm:
 *  an address on the record, or a networked board or firmware (a Bambu only
 *  with its serial, since it has no address to give). */
export function notOnTheFloor(records: MachineRecord[], linkedMachineIds: ReadonlySet<string>): NotOnFloorPrinter[] {
  const out: NotOnFloorPrinter[] = [];
  for (const r of records) {
    if (r.retired || linkedMachineIds.has(r.id) || !isPrinterRecord(r)) continue;
    const kind = connectKindOf(r);
    const host = hostOf(r);
    const networked = !!host || (kind === "bambu" ? !!text(r.fields.serial_number) : kind !== null);
    if (!networked) continue;
    const k = connectKind(kind);
    out.push({
      machine_id: r.id,
      name: r.name,
      kind,
      kind_label: k?.label ?? null,
      host,
      needs: k?.secret ?? null,
      connect_path: appConnectPath({ kind, name: r.name, host, machine: r.id }),
      device_id: bridgeDeviceId(kind, host, text(r.fields.serial_number)),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ── adding a connection ──────────────────────────────────────────────────────

export interface FarmBridge {
  /** The id a connection stores; null for a workspace's first bridge. */
  bridge: string | null;
  name: string | null;
  connected: boolean;
}

export interface FarmDevice { id: string; name: string }

/** Everything add-connection touches outside itself, so what it decides can be
 *  tested without a database, a bridge or a printer. */
export interface FarmDeps {
  bridges(): Promise<FarmBridge[]>;
  /** The base addresses connections already use, so a new instance id is its own. */
  existingBaseUrls(): Promise<string[]>;
  create(input: { type: "edge_adapter"; label: string; base_url: string; config: Record<string, unknown> }): Promise<{ ok: true; id: string } | { ok: false; message: string }>;
  /** The machine record this names (id or name), or why it names none. */
  machine(ref: string): Promise<{ ok: true; id: string; name: string } | { ok: false; message: string }>;
  /** What the new connection's bridge says it has, or why it cannot say now. */
  devices(connectionId: string): Promise<{ ok: true; devices: FarmDevice[] } | { ok: false; message: string }>;
  link(l: { connection_id: string; device: FarmDevice; machine_id: string; machine_label: string }): Promise<void>;
}

export type AddResult =
  | { ok: true; summary: string; data: Record<string, unknown> }
  | { ok: false; error: string; data?: Record<string, unknown> };

/** Words that mean a value is a secret, wherever an assistant puts it. */
const SECRETY = /key|pass|secret|token|code|credential|pin\b/i;

export async function addFarmConnection(deps: FarmDeps, args: Record<string, unknown>): Promise<AddResult> {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  const kindKey = str("kind");
  const label = str("label");
  const host = str("host").replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
  const port = str("port");
  const machineRef = str("machine");
  const path = appConnectPath({ kind: kindKey || null, name: label || null, host: host || null, machine: machineRef || null });

  // A secret is never taken through the assistant, whatever the kind: it would
  // sit in the chat. Say where to type it.
  const secretArg = Object.keys(args).find((k) => SECRETY.test(k) && args[k] != null && args[k] !== "");
  if (secretArg) return { ok: false, error: `A password, key or code is typed in the app, never to the assistant. Open ${path} to add this connection there.`, data: { path } };

  const kind = connectKind(kindKey);
  if (!kind) return { ok: false, error: `Say what kind of machine it is: ${CONNECT_KINDS.map((k) => `${k.key} (${k.label})`).join(", ")}.` };
  if (kind.secret) {
    return { ok: false, error: `${kind.label} needs ${kind.secret}, which is typed in the app, never to the assistant. Open ${path} to add it there; it is prefilled from what you gave.`, data: { path } };
  }
  if (!label) return { ok: false, error: "Give the connection a name (label)." };
  if (!host) return { ok: false, error: "Give the printer's IP address or hostname (host)." };
  if (port && !/^\d{1,5}$/.test(port)) return { ok: false, error: `The port is a number, not "${port}".` };

  let machine: { id: string; name: string } | null = null;
  if (machineRef) {
    const m = await deps.machine(machineRef);
    if (!m.ok) return { ok: false, error: m.message };
    machine = m;
  }

  // The bridge: a tunnel bridge is how a hosted workspace reaches a printer on a shop network.
  const bridges = await deps.bridges();
  const want = str("bridge").toLowerCase();
  let bridge: FarmBridge | undefined;
  if (want) {
    bridge = bridges.find((b) => (b.name ?? "").toLowerCase() === want || (b.bridge ?? "") === str("bridge"));
    if (!bridge) return { ok: false, error: `No bridge called "${str("bridge")}". This workspace has ${bridges.map((b) => b.name ?? "the default bridge").join(", ") || "none"}.` };
  } else if (bridges.length === 1) bridge = bridges[0];
  else if (bridges.length === 0) return { ok: false, error: "This workspace has no bridge to reach a printer on a shop network. Set one up in the app (Edge bridges), then add the connection.", data: { path } };
  else return { ok: false, error: `Say which bridge reaches it: ${bridges.map((b) => b.name ?? "the default bridge").join(", ")}.` };

  const used = new Set((await deps.existingBaseUrls()).map((u) => u.toLowerCase()));
  const stem = label.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || kind.key;
  let id = stem;
  for (let n = 2; used.has(`cobblr-edge://${id}`); n++) id = `${stem}-${n}`;

  const made = await deps.create({
    type: "edge_adapter",
    label,
    base_url: `cobblr-edge://${id}`,
    config: { driver: kind.driver, ...kind.config, ...(bridge?.bridge ? { bridge: bridge.bridge } : {}), host, ...(port ? { port } : {}) },
  });
  if (!made.ok) return { ok: false, error: made.message };

  const base = { connection: made.id, label, path: "/configuration/digifab" };
  if (!machine) return { ok: true, summary: `Added ${label} (${kind.label}) at ${host}.`, data: { ...base, linked: null } };

  // The bridge names its printers by a rule of each driver, so a bridge that is not
  // answering does not stop the link: the printer reads out of contact until it does.
  const seen = await deps.devices(made.id);
  const bridgeName = bridge?.name ?? "the bridge";
  if (!seen.ok) {
    const assumed = bridgeDeviceId(kind.key, host);
    if (!assumed) {
      return { ok: true, summary: `Added ${label} (${kind.label}) at ${host}. It is not linked to ${machine.name} yet: ${bridgeName} did not answer (${seen.message}) and does not name this kind in advance. Link it to the record once it does.`, data: { ...base, linked: null, machine: machine.id } };
    }
    await deps.link({ connection_id: made.id, device: { id: assumed, name: label }, machine_id: machine.id, machine_label: machine.name });
    return { ok: true, summary: `Added ${label} (${kind.label}) at ${host} and linked it to ${machine.name}. ${bridgeName} did not answer (${seen.message}), so it shows out of contact until it does.`, data: { ...base, linked: { device: assumed, machine: machine.id }, out_of_contact: true } };
  }
  const device = seen.devices.length === 1 ? seen.devices[0]! : seen.devices.find((d) => d.name.toLowerCase() === label.toLowerCase());
  if (!device) {
    return { ok: true, summary: `Added ${label} (${kind.label}) at ${host}. It is not linked to ${machine.name}: ${seen.devices.length ? "it lists more than one printer, so say which one to link" : "it lists no printer yet"}.`, data: { ...base, linked: null, machine: machine.id, devices: seen.devices } };
  }
  await deps.link({ connection_id: made.id, device, machine_id: machine.id, machine_label: machine.name });
  return { ok: true, summary: `Added ${label} (${kind.label}) at ${host} and linked it to ${machine.name}.`, data: { ...base, linked: { device: device.id, machine: machine.id } } };
}

// ── linking a device to a machine record ─────────────────────────────────────

export interface LinkDevice extends FarmDevice {
  /** What the manager says the printer is, besides its id (a Bambu's serial). */
  serial: string;
}

export interface LinkDeps {
  machine(ref: string): Promise<{ ok: true; record: MachineRecord } | { ok: false; message: string }>;
  connections(): Promise<{ id: string; label: string }[]>;
  devices(connectionId: string): Promise<{ ok: true; devices: LinkDevice[] } | { ok: false; message: string }>;
  links(): Promise<{ connection_id: string; remote_device_id: string; machine_id: string }[]>;
  save(l: { connection_id: string; device: FarmDevice; machine_id: string; machine_label: string }): Promise<void>;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Link the printer a connection lists to the machine record it is. Found by the
 *  device's name or id, by a serial number, or by the record's own serial number. */
export async function linkFarmDevice(deps: LinkDeps, args: Record<string, unknown>): Promise<AddResult> {
  const arg = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  if (!arg("machine")) return { ok: false, error: "Say which machine record the printer is (machine)." };
  const m = await deps.machine(arg("machine"));
  if (!m.ok) return { ok: false, error: m.message };
  const record = m.record;

  let conns = await deps.connections();
  if (arg("connection")) {
    conns = conns.filter((c) => c.id === arg("connection") || same(c.label, arg("connection")));
    if (!conns.length) return { ok: false, error: `No connection called "${arg("connection")}".` };
  }
  if (!conns.length) return { ok: false, error: "This workspace has no machine connections to link from." };

  const wantSerial = arg("serial") || text(record.fields.serial_number);
  const found: { connection: { id: string; label: string }; device: LinkDevice }[] = [];
  const silent: string[] = [];
  for (const c of conns) {
    const seen = await deps.devices(c.id);
    if (!seen.ok) { silent.push(`${c.label} (${seen.message})`); continue; }
    for (const d of seen.devices) {
      const named = arg("device") !== "" && (d.id === arg("device") || same(d.name, arg("device")));
      const serial = arg("device") === "" && wantSerial !== "" && (same(d.id, wantSerial) || same(d.serial, wantSerial));
      if (named || serial) found.push({ connection: c, device: d });
    }
  }
  const said = silent.length ? ` Could not ask ${silent.join(", ")}.` : "";
  if (!found.length) {
    const what = arg("device") ? `"${arg("device")}"` : wantSerial ? `serial ${wantSerial}` : `${record.name}'s serial number (it has none, so name the device)`;
    return { ok: false, error: `No device matched ${what}.${said}` };
  }
  if (found.length > 1) return { ok: false, error: `More than one device matched: ${found.map((f) => `${f.device.name} on ${f.connection.label}`).join("; ")}. Name the connection.` };

  const { connection, device } = found[0]!;
  const links = await deps.links();
  if (links.some((l) => l.machine_id === record.id && !(l.connection_id === connection.id && l.remote_device_id === device.id))) {
    return { ok: false, error: `${record.name} is already linked to another printer. Unlink it in the app first, so a job for it cannot go to the wrong bed.` };
  }
  const previous = links.find((l) => l.connection_id === connection.id && l.remote_device_id === device.id)?.machine_id ?? null;
  const data = { connection: connection.id, device: device.id, machine: record.id, previous_machine: previous };
  if (previous === record.id) return { ok: true, summary: `${device.name} on ${connection.label} is already linked to ${record.name}.`, data };
  await deps.save({ connection_id: connection.id, device: { id: device.id, name: device.name }, machine_id: record.id, machine_label: record.name });
  return { ok: true, summary: `Linked ${device.name} on ${connection.label} to ${record.name}.`, data };
}

// ── refreshing a connection's devices ────────────────────────────────────────

export interface RefreshDeps {
  connections(): Promise<{ id: string; label: string }[]>;
  /** Drop what the floor remembers of it, so its next read asks again. */
  forget(connectionId: string): void;
  devices(connectionId: string): Promise<{ ok: true; devices: (FarmDevice & { state?: string | null })[] } | { ok: false; message: string }>;
}

/** Ask a connection's manager what it has now. A manager that does not answer is
 *  said so: an empty list because it is down is not an empty list. */
export async function refreshFarmConnection(deps: RefreshDeps, ref: string): Promise<AddResult> {
  const conns = await deps.connections();
  const named = conns.find((c) => c.id === ref || same(c.label, ref));
  if (!named) return { ok: false, error: ref ? `No connection called "${ref}". There is ${conns.map((c) => c.label).join(", ") || "none"}.` : `Say which connection: ${conns.map((c) => c.label).join(", ") || "there is none"}.` };
  deps.forget(named.id);
  const seen = await deps.devices(named.id);
  if (!seen.ok) return { ok: true, summary: `${named.label} did not answer: ${seen.message}.`, data: { connection: named.id, answered: false, said: seen.message, devices: [] } };
  const devices = seen.devices.map((d) => ({ id: d.id, name: d.name, state: d.state ?? null }));
  return {
    ok: true,
    summary: devices.length ? `${named.label} lists ${devices.map((d) => d.name).join(", ")}.` : `${named.label} answered and lists no printers.`,
    data: { connection: named.id, answered: true, devices },
  };
}

// ── changing a connection's address, port or name (#9997) ────────────────────

/** The settings a bridge connection keeps that are not secrets: what Change
 *  may write and what Undo puts back. Anything else stored beside them (a key,
 *  a password, an access code) is a secret. */
export const PLAIN_BRIDGE_KEYS = ["driver", "bridge", "host", "port", "profile"] as const;

/** Does this stored bridge config hold a secret? */
export const holdsSecret = (edge: Record<string, unknown>): boolean => Object.keys(edge).some((k) => !(PLAIN_BRIDGE_KEYS as readonly string[]).includes(k) && edge[k] != null && edge[k] !== "");

/** The stored settings that are secrets. */
export const secretKeysOf = (edge: Record<string, unknown>): string[] => Object.keys(edge).filter((k) => !(PLAIN_BRIDGE_KEYS as readonly string[]).includes(k) && edge[k] != null && edge[k] !== "");

/** A connection as Change sees it. */
export interface ChangeableConnection { id: string; label: string; type: string; edge: Record<string, unknown> }

export interface ChangeDeps {
  /** The connection this names (id or name), or null. */
  find(ref: string): Promise<ChangeableConnection | null>;
  /** The other connections' names, so two never share one. */
  labels(): Promise<{ id: string; label: string }[]>;
  save(id: string, patch: { label?: string; edge?: Record<string, unknown> }): Promise<void>;
}

const cleanHost = (v: string) => v.trim().replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");

/** The message that sends a person to the app, where the secret is typed. */
export const secretAgainSentence = (label: string) =>
  `${label} keeps a password, key or code for the address it has now. A new address needs it typed in again in the app, so a secret never goes to another machine: open /configuration/digifab, Edit ${label}.`;

/** Change a bridge connection's name, address or port. Never takes or sends a
 *  secret: a connection that holds one is changed in the app, where it is typed
 *  again. Returns what it was, so Undo puts exactly that back. */
export async function changeFarmConnection(deps: ChangeDeps, args: Record<string, unknown>): Promise<AddResult> {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : typeof args[k] === "number" ? String(args[k]) : "");
  const has = (k: string) => args[k] !== undefined && args[k] !== null && args[k] !== "";
  const secretArg = Object.keys(args).find((k) => SECRETY.test(k) && k !== "connection" && args[k] != null && args[k] !== "");
  if (secretArg) return { ok: false, error: "A password, key or code is typed in the app, never to the assistant. Open /configuration/digifab and Edit the connection there." };
  if (!str("connection")) return { ok: false, error: "Say which connection (connection: its name or id)." };
  const conn = await deps.find(str("connection"));
  if (!conn) return { ok: false, error: `No connection called "${str("connection")}".` };
  if (conn.type !== "edge_adapter") return { ok: false, error: `${conn.label} is not a machine reached through a bridge, so it is changed in the app.` };
  const label = has("label") ? str("label") : "";
  const host = has("host") ? cleanHost(str("host")) : "";
  const port = has("port") ? str("port") : "";
  if (!label && !host && !port) return { ok: false, error: "Say what to change: label, host or port." };
  if (has("host") && !host) return { ok: false, error: "Give the printer's IP address or hostname (host)." };
  if (/\s/.test(host) || (host && !/^[A-Za-z0-9._:-]+$/.test(host))) return { ok: false, error: `"${host}" is not an address. Give an IP address or a hostname.` };
  if (port && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return { ok: false, error: `The port is a number from 1 to 65535, not "${port}".` };
  if (label && (await deps.labels()).some((c) => c.id !== conn.id && c.label.toLowerCase() === label.toLowerCase())) return { ok: false, error: `Another connection is already called "${label}".` };

  const was = { label: conn.label, host: typeof conn.edge.host === "string" ? conn.edge.host : "", port: conn.edge.port == null ? "" : String(conn.edge.port) };
  const moves = (host !== "" && host.toLowerCase() !== was.host.toLowerCase()) || (port !== "" && port !== was.port);
  if (moves && holdsSecret(conn.edge)) return { ok: false, error: secretAgainSentence(conn.label), data: { path: "/configuration/digifab", needs: "the stored password, key or code typed again in the app" } };

  const edge = { ...conn.edge, ...(host ? { host } : {}), ...(port ? { port } : {}) };
  const nothing = (!label || label === was.label) && !moves;
  if (nothing) return { ok: true, summary: `${conn.label} is already like that.`, data: { connection: conn.id, changed: false, was } };
  await deps.save(conn.id, { ...(label && label !== was.label ? { label } : {}), ...(moves ? { edge } : {}) });
  const parts = [
    label && label !== was.label ? `renamed it ${label}` : "",
    moves ? `moved it to ${host || was.host}${(port || was.port) ? `:${port || was.port}` : ""}` : "",
  ].filter(Boolean);
  return {
    ok: true,
    summary: `${conn.label}: ${parts.join(" and ")}. Test the connection to check it answers there.`,
    data: { connection: conn.id, changed: true, was, now: { label: label || was.label, host: host || was.host, port: port || was.port }, path: "/configuration/digifab" },
  };
}

// ── a record that names a different address than its connection ─────────────

export interface AddressDrift {
  machine_id: string;
  name: string;
  /** The address the machine record keeps (local_ip). */
  record_address: string;
  connection_id: string;
  connection_label: string;
  /** The address the connection goes to. */
  connection_address: string;
  /** The page that changes the connection. */
  path: string;
}

const sameHost = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Linked printers whose record keeps one address and whose connection goes to
 *  another: one of them is stale, and the floor says which two disagree. A
 *  record with no address, or a connection with none, says nothing. */
export function addressDrifts(
  links: ReadonlyArray<{ connection_id: string; machine_id: string }>,
  connections: ReadonlyMap<string, { label: string; host: string }>,
  records: ReadonlyArray<MachineRecord>,
): AddressDrift[] {
  const byId = new Map(records.map((r) => [r.id, r]));
  const out: AddressDrift[] = [];
  const seen = new Set<string>();
  for (const l of links) {
    const r = byId.get(l.machine_id);
    const c = connections.get(l.connection_id);
    if (!r || !c || r.retired || seen.has(r.id)) continue;
    const recordAddress = hostOf(r);
    if (!recordAddress || !c.host || sameHost(recordAddress, c.host)) continue;
    seen.add(r.id);
    out.push({ machine_id: r.id, name: r.name, record_address: recordAddress, connection_id: l.connection_id, connection_label: c.label, connection_address: c.host, path: "/configuration/digifab" });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
