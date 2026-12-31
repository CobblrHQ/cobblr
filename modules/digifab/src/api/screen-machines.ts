// The machines a wall screen may be allowed to press (#10302): which device an
// action would reach, and what would happen, in the words a person confirms.
//
// The platform decides whether the owner ticked it; this only says what the
// press IS. Each action hands back the arguments it was read from and no
// others: a yes to a machine's open problem, or an approval made at another
// station, is a person's word, and code on a wall cannot give it.
import { platform } from "@cobblr/platform-contract";
import { registerScreenMachines, type ScreenMachine, type ScreenPress, type ScreenPressTarget } from "@cobblr/platform-contract/app-screen";
import { FilamentSourcesSchema } from "@cobblr/platform-contract/filament-sources";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../db.js";
import { buildDriver } from "./connections.js";
import { fetchDevicesCached } from "./fleet-device-cache.js";
import { devicesOf } from "./link-device-action.js";
import { pickBambuDevice } from "./print-from-card-action.js";
import { StopArgs } from "./stop-action.js";

const MACHINE_KIND = "machines:machine";
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** One machine is one device on one connection, however an action spells it. */
export const machineIdOf = (connectionId: string, deviceId: string): string => `${connectionId}:${deviceId}`;

type Db = Kysely<DigifabDB>;
type Refused = { refused: string };
const refuse = (refused: string): Refused => ({ refused });
const dbOf = async (orgId: string) => (await platform().tenants.getDb(orgId)) as Db;

async function machineOf(db: Db, connectionId: string, deviceId: string): Promise<ScreenMachine> {
  const link = await db.selectFrom("digifab_device_links").select(["machine_label", "remote_device_name"]).where("connection_id", "=", connectionId).where("remote_device_id", "=", deviceId).executeTakeFirst();
  return { id: machineIdOf(connectionId, deviceId), name: link?.machine_label || link?.remote_device_name || "" };
}

async function machineOfJob(db: Db, jobId: string): Promise<{ machine: ScreenMachine; file: string } | Refused> {
  const job = UUID.test(jobId) ? await db.selectFrom("digifab_jobs").select(["connection_id", "target_device", "file_ref"]).where("id", "=", jobId).executeTakeFirst() : null;
  if (!job) return refuse("That job is not there.");
  if (!job.connection_id || !job.target_device) return refuse("That job has no printer chosen yet. Choose one in Cobblr first.");
  return { machine: await machineOf(db, job.connection_id, job.target_device), file: job.file_ref };
}

/** A press that names its device by connection_id and device_id. */
async function byKey(db: Db, args: Record<string, unknown>): Promise<{ machine: ScreenMachine; connection_id: string; device_id: string } | Refused> {
  const connection_id = text(args.connection_id);
  const device_id = text(args.device_id);
  if (!UUID.test(connection_id) || !device_id) return refuse("Say which machine: its connection_id and device_id.");
  return { machine: await machineOf(db, connection_id, device_id), connection_id, device_id };
}

/** A press that names a Bambu printer by words, read as its handler reads
 *  them, and handed on by id so the handler can only find that one. */
async function byBambuName(db: Db, orgId: string, args: Record<string, unknown>): Promise<{ machine: ScreenMachine; connection: string; device: string } | Refused> {
  const wanted = text(args.connection).toLowerCase();
  const all = (await platform().devices.connections().list(orgId)).filter((c) => c.type === "bambu" && c.enabled !== false);
  const found = wanted ? all.filter((c) => c.id === wanted || c.label.toLowerCase() === wanted) : all;
  if (found.length !== 1) return refuse(found.length ? "Say which Bambu connection the printer is on." : "This workspace has no such Bambu connection.");
  const connection = found[0]!.id;
  const seen = await devicesOf(db, orgId, connection);
  if (!seen.ok) return refuse(`Could not read the printers: ${seen.message}`);
  const picked = pickBambuDevice(seen.devices, text(args.device));
  if (!picked.ok) return refuse(picked.message);
  const machine = await machineOf(db, connection, picked.device.id);
  return { machine: { ...machine, name: machine.name || picked.device.name }, connection, device: picked.device.id };
}

/** A number as the app gave it, or null when it is not one. */
function numberOf(v: unknown): number | null {
  const n = typeof v === "number" ? v : text(v) === "" ? NaN : Number(text(v));
  return Number.isFinite(n) ? n : null;
}

/** The tray as the printer's own screen counts it: AMS 2, tray 1 is tray 4 on the wire. */
const trayWords = (tray: number | null): string => (tray === null || tray === 254 ? "the spool outside" : `AMS ${Math.floor(tray / 4) + 1}, tray ${(tray % 4) + 1}`);

type Reader = (db: Db, orgId: string, target: ScreenPressTarget) => Promise<ScreenPress | Refused>;

const heat = (what: string): Reader => async (db, orgId, { args }) => {
  const at = await byBambuName(db, orgId, args);
  if ("refused" in at) return at;
  const temperature = numberOf(args.temperature);
  if (temperature === null) return refuse("Say the temperature in degrees C.");
  return { machine: at.machine, args: { connection: at.connection, device: at.device, temperature }, says: [temperature === 0 ? `The ${what} heater turns off.` : `The ${what} heats to ${temperature} °C.`] };
};

const READERS: Record<string, Reader> = {
  "digifab:stop": async (db, _orgId, { args }) => {
    const said = StopArgs.safeParse(args);
    if (!said.success) return refuse(said.error.issues[0]?.message ?? "Say what to stop.");
    const { command, job_id, connection_id, device_id } = said.data;
    const says = [command === "pause" ? "It pauses." : "It stops what it is doing."];
    if (job_id) {
      const job = await machineOfJob(db, job_id);
      return "refused" in job ? job : { machine: job.machine, args: { command, job_id }, says };
    }
    return { machine: await machineOf(db, connection_id!, device_id!), args: { command, connection_id, device_id }, says };
  },
  "digifab:send": async (db, _orgId, { entity, args }) => {
    const job_id = text(args.job_id) || (entity?.kind === "digifab:job" ? entity.id : "");
    const job = await machineOfJob(db, job_id);
    return "refused" in job ? job : { machine: job.machine, args: { job_id }, says: [`It starts printing ${job.file}.`, "The machine moves and heats."] };
  },
  "digifab:print-from-card": async (db, orgId, { args }) => {
    const at = await byBambuName(db, orgId, args);
    if ("refused" in at) return at;
    const file = text(args.file);
    if (!file) return refuse("Say which file on the printer's card to print.");
    const sources = FilamentSourcesSchema.safeParse(args.filament_sources ?? []);
    if (!sources.success) return refuse(sources.error.issues[0]?.message ?? "Choose valid filament sources.");
    const bedClear = args.bed_clear === true;
    return {
      machine: at.machine,
      args: { connection: at.connection, device: at.device, file, ...(sources.data.length ? { filament_sources: sources.data } : {}), ...(bedClear ? { bed_clear: true } : {}) },
      says: [
        `It starts printing ${file} from its card.`,
        "The machine moves and heats.",
        ...sources.data.map((s) => `Filament ${s.filament + 1} comes from ${s.source === "external" ? "the spool outside" : `AMS ${s.unit + 1}, tray ${s.tray + 1}`}.`),
        ...(bedClear ? ["You are saying the bed is empty."] : []),
      ],
    };
  },
  "digifab:mark-bed-clear": async (db, _orgId, { args }) => {
    const at = await byKey(db, args);
    return "refused" in at ? at : { machine: at.machine, args: { connection_id: at.connection_id, device_id: at.device_id }, says: ["You are saying the bed is empty. The next print may then start."] };
  },
  "digifab:clear-this-bed": async (db, _orgId, { args }) => {
    const at = await byKey(db, args);
    return "refused" in at ? at : { machine: at.machine, args: { connection_id: at.connection_id, device_id: at.device_id }, says: ["The machine moves to push its part off the bed."] };
  },
  "digifab:set-nozzle-temperature": heat("nozzle"),
  "digifab:set-bed-temperature": heat("bed"),
  "digifab:load-material": async (db, orgId, { args }) => {
    const at = await byBambuName(db, orgId, args);
    if ("refused" in at) return at;
    const tray = args.tray == null || args.tray === "" ? null : numberOf(args.tray);
    const temperature = args.temperature == null || args.temperature === "" ? null : numberOf(args.temperature);
    if (args.tray != null && args.tray !== "" && tray === null) return refuse("Say the tray as a number.");
    if (args.temperature != null && args.temperature !== "" && temperature === null) return refuse("Say the temperature in degrees C.");
    return {
      machine: at.machine,
      args: { connection: at.connection, device: at.device, ...(tray === null ? {} : { tray }), ...(temperature === null ? {} : { temperature }) },
      says: [`The nozzle heats${temperature === null ? "" : ` to ${temperature} °C`} and filament is fed in from ${trayWords(tray)}.`],
    };
  },
  "digifab:unload-material": async (db, orgId, { args }) => {
    const at = await byBambuName(db, orgId, args);
    if ("refused" in at) return at;
    const temperature = args.temperature == null || args.temperature === "" ? null : numberOf(args.temperature);
    if (args.temperature != null && args.temperature !== "" && temperature === null) return refuse("Say the temperature in degrees C.");
    return { machine: at.machine, args: { connection: at.connection, device: at.device, ...(temperature === null ? {} : { temperature }) }, says: [`The nozzle heats${temperature === null ? "" : ` to ${temperature} °C`} and the filament is pulled out.`] };
  },
  "digifab:material-change-answer": async (db, orgId, { args }) => {
    const at = await byBambuName(db, orgId, args);
    if ("refused" in at) return at;
    const answer = text(args.answer).toLowerCase();
    if (answer !== "done" && answer !== "retry") return refuse("Say whether the filament change is done, or to try it again.");
    return { machine: at.machine, args: { connection: at.connection, device: at.device, answer }, says: [answer === "done" ? "You are saying the filament is in. The machine carries on." : "The machine tries the filament change again."] };
  },
};

READERS["digifab:load-on-printer"] = async (_db, orgId, { entity, args }) => {
  const machine_id = entity?.id ?? text(args.machine_id);
  const machine = await ofMachineRecord(orgId, { kind: MACHINE_KIND, id: machine_id });
  if (!machine) return refuse("Say which printer (machine_id), one that is linked to its device.");
  const part_id = text(args.part_id);
  const spool = part_id ? await platform().entities.lookup(orgId, "inventory:part", part_id).catch(() => null) : null;
  if (!spool) return refuse("Say which spool (part_id).");
  const slot = text(args.slot);
  const left = text(args.left);
  const left_g = args.left_g == null || args.left_g === "" ? null : numberOf(args.left_g);
  return {
    machine,
    args: { machine_id, part_id, ...(slot ? { slot } : {}), ...(left ? { left } : {}), ...(left_g === null ? {} : { left_g }) },
    says: [`You are saying ${spool.title} is on it${slot ? `, in slot ${slot}` : ""}.`, ...(left_g !== null ? [`Its stock is set to ${left_g} g.`] : left ? [`Its stock is set to ${left.replace(/_/g, " ")}.`] : [])],
  };
};

/** The one device a machine's record is linked to; none, or several, is no answer. */
async function ofMachineRecord(orgId: string, record: { kind: string; id: string }): Promise<ScreenMachine | null> {
  if (record.kind !== MACHINE_KIND || !UUID.test(record.id)) return null;
  const db = await dbOf(orgId);
  const links = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id"]).where("machine_id", "=", record.id).execute();
  return links.length === 1 ? machineOf(db, links[0]!.connection_id, links[0]!.remote_device_id) : null;
}

async function listMachines(orgId: string): Promise<ScreenMachine[]> {
  const db = await dbOf(orgId);
  const names = new Map<string, string>();
  const links = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id", "remote_device_name", "machine_label"]).execute();
  const connections = (await platform().devices.connections().list(orgId)).filter((c) => c.enabled !== false);
  // A manager that does not answer leaves out its devices nobody linked, and
  // never the page: what the owner ticked stays ticked either way.
  await Promise.all(connections.map(async (c) => {
    try {
      const row = await platform().devices.connections().getInternal(orgId, c.id);
      if (!row) return;
      for (const d of (await fetchDevicesCached(db, await buildDriver(db, orgId, row), c.id)).devices) names.set(machineIdOf(c.id, d.id), d.name || d.id);
    } catch (err) {
      console.warn(`[digifab] could not list the machines of ${c.id} for a screen's permissions:`, (err as Error).message);
    }
  }));
  const live = new Set(connections.map((c) => c.id));
  for (const l of links) if (live.has(l.connection_id)) names.set(machineIdOf(l.connection_id, l.remote_device_id), l.machine_label || l.remote_device_name || l.remote_device_id);
  return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

export function registerDigifabScreenMachines(): void {
  registerScreenMachines("digifab", {
    actions: Object.keys(READERS),
    list: listMachines,
    async read(orgId, actionId, target) {
      const reader = READERS[actionId];
      return reader ? reader(await dbOf(orgId), orgId, target) : refuse("That cannot be pressed from a screen.");
    },
    answers: {
      heat: ["digifab:set-nozzle-temperature", "digifab:set-bed-temperature", "digifab:load-material", "digifab:unload-material", "digifab:material-change-answer"],
      start: ["digifab:send", "digifab:print-from-card"],
    },
    ofRecord: ofMachineRecord,
  });
}
