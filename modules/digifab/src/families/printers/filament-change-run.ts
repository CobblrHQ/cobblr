// "Change filament", carried out (#10291). Every rule is in filament-change.ts;
// this file loads the stored change and the printer's last report, lets the
// rules say what is next, hands their command to the printer, and keeps the
// question that stands in the room the same as the one the rules give.
//
// A change is written before its command is sent and never sent twice: the row's
// `version` lets one writer win, and a command found half sent after a restart
// counts as unanswered, so the printer's reading says what became of it.

import { isDeepStrictEqual } from "node:util";
import { platform } from "@cobblr/platform-contract";
import { normaliseActionResult } from "@cobblr/platform-contract/action-result";
import { nameColour, normalizeColour } from "@cobblr/platform-contract/colour";
import { countOf, withArticle } from "@cobblr/platform-contract/plural";
import type { OpenRoomQuestion, PlatformRoomQuestions, RoomQuestionOutcome } from "@cobblr/platform-contract/room-question";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import type { Kysely, Selectable } from "kysely";
import type { DigifabDB } from "../../db.js";
import type { CloudCommand, CommandResult } from "../../drivers/types.js";
import { buildDriver } from "../../api/connections.js";
import { machineHoldRefusal } from "../../core/holds.js";
import { spoolForPrinter } from "./api/printing-profiles.js";
import { GENERIC_FILAMENT, HEATER_LIMITS, MIN_FILAMENT_TEMP } from "./bambu/bambu-cloud-commands.js";
import { normaliseModel } from "./bambu/bambu-lock.js";
import { TTL_MS } from "./bambu/bambu-status-store.js";
import { activeSlot, readTrays } from "./bambu/tray-reading.js";
import { onFilamentAsk, type FilamentAsk, type FilamentGuided } from "../../print-seams.js";
import type { DigifabFilamentChangesTable } from "./db.js";
import "./db.js";
import { placeOn, rankRecent, spoolCandidates, type Candidate } from "./filament-follow.js";
import {
  begin, cannotStart, heatFor, isFinal, isPrinting, materialFamily, progress, questionFor, short, step, takesASpool,
  type Answer, type ChangeState, type Command, type Mode, type Question, type Reading, type SpoolFacts, type Start,
} from "./filament-change.js";
import { loadedOn, MACHINE_KIND } from "./loaded-spools.js";
import { askAbout, releaseAnswer } from "./slot-questions.js";
import { matchSpools } from "./spool-lookup.js";

type Db = Kysely<DigifabDB>;
type Row = Selectable<DigifabFilamentChangesTable>;

const THING_KIND = "inventory:part";
export const SOURCE = "digifab:filament-change";
const VIA = "changed the filament";
const CHANGE_PASS = "digifab.filament-change";
/** The models whose external spool has been changed this way on a real printer (normalised). */
export const CHANGE_PROVEN_MODELS: readonly string[] = ["P1P"];
/** A command nobody heard the end of: the process that sent it is gone. */
const ABANDONED_MS = 60_000;

/** A printer the commands go to. */
export interface ChangePrinter {
  model: string;
  firmwareRefusal(name: string): string | null;
  send(command: CloudCommand): Promise<CommandResult>;
}
export interface ChangeDeps {
  now(): number;
  printer(db: Db, orgId: string, connectionId: string, serial: string): Promise<ChangePrinter | { refused: string }>;
}

interface CloudDriver {
  modelOf(serial: string): string;
  firmwareRefusal(deviceId: string, name: string): string | null;
  sendCloudCommand(deviceId: string, command: CloudCommand): Promise<CommandResult>;
}
const isCloud = (d: unknown): d is CloudDriver => typeof (d as CloudDriver | null)?.sendCloudCommand === "function" && typeof (d as CloudDriver).modelOf === "function";

const realDeps: ChangeDeps = {
  now: () => Date.now(),
  async printer(db, orgId, connectionId, serial) {
    const store = platform().devices.connections();
    const [connection, shown] = await Promise.all([store.getInternal(orgId, connectionId), store.get(orgId, connectionId)]);
    if (!connection || shown?.enabled === false) return { refused: "Its connection is gone or switched off." };
    if (connection.type !== "bambu") return { refused: "Cobblr has only been shown to do this on a Bambu printer over Bambu's cloud." };
    const driver = await buildDriver(db, orgId, connection);
    if (!isCloud(driver)) return { refused: "Cobblr has only been shown to do this on a Bambu printer over Bambu's cloud." };
    return {
      model: driver.modelOf(serial),
      firmwareRefusal: (name) => driver.firmwareRefusal(serial, name),
      send: (command) => driver.sendCloudCommand(serial, command),
    };
  },
};

// ── The printer's reading ───────────────────────────────────────────────

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The printer's own report, as the rules read it. Pure. */
export function readingFrom(report: Record<string, unknown> | null, at: Date | null, now: number, autoConfirm: boolean): Reading {
  const p = report ?? {};
  const head = num(p.hw_switch_state);
  const ext = readTrays(p).find((t) => t.source === "ext");
  return {
    now,
    live: !!at && now - at.getTime() < TTL_MS,
    state: String(p.gcode_state ?? "").toUpperCase(),
    printError: num(p.print_error) ?? 0,
    hms: (Array.isArray(p.hms) ? p.hms : []).map((h) => ({ attr: num(rec(h).attr) ?? 0, code: num(rec(h).code) ?? 0 })).filter((h) => h.attr || h.code),
    inHead: head === 1 ? 1 : head === 0 ? 0 : null,
    amsStatus: num(p.ams_status),
    nozzle: num(p.nozzle_temper),
    target: num(p.nozzle_target_temper),
    tray: ext ? { type: ext.type, color: ext.color } : null,
    autoConfirm,
  };
}

async function reportOf(db: Db, connId: string, serial: string): Promise<{ report: Record<string, unknown> | null; at: Date | null }> {
  const row = await db.selectFrom("digifab_bambu_status").select(["report", "updated_at"]).where("connection_id", "=", connId).where("serial", "=", serial).executeTakeFirst();
  return { report: row?.report ?? null, at: row ? new Date(row.updated_at) : null };
}

async function readingOf(db: Db, connId: string, serial: string, now: number): Promise<Reading> {
  const [{ report, at }, settings] = await Promise.all([
    reportOf(db, connId, serial),
    db.selectFrom("digifab_device_settings").select("auto_confirm_filament").where("connection_id", "=", connId).where("remote_device_id", "=", serial).executeTakeFirst(),
  ]);
  return readingFrom(report, at, now, settings?.auto_confirm_filament === true);
}

// ── Spools ──────────────────────────────────────────────────────────────

async function factsOf(orgId: string, partId: string, where: string | null = null): Promise<SpoolFacts | null> {
  const s = await spoolForPrinter(orgId, THING_KIND, partId).catch(() => null);
  if (!s) return null;
  const range = s.values?.nozzle_temp_c;
  return {
    id: partId, name: s.spool.name ?? "the spool", material: s.material, color: normalizeColour(s.color),
    range: Array.isArray(range) ? [Number(range[0]), Number(range[1])] : null, gramsLeft: s.grams_left, where,
  };
}

const everySpool = async (orgId: string): Promise<Candidate[]> => placeOn(orgId, await spoolCandidates(orgId));

async function offersFrom(orgId: string, spools: readonly Candidate[], most: number): Promise<SpoolFacts[]> {
  const facts = await Promise.all(spools.slice(0, most).map((c) => factsOf(orgId, c.id, c.where ?? null)));
  return facts.filter((f): f is SpoolFacts => !!f);
}

/** The spools to offer before anything is scanned: the ones the waiting print wants first, then the last used. */
async function likely(orgId: string, machineId: string, waiting: string | null, notThis: string | null): Promise<SpoolFacts[]> {
  const wants = materialFamily(waiting);
  const ranked = rankRecent((await everySpool(orgId)).filter((c) => c.id !== notThis), machineId);
  const fits = (c: Candidate) => (wants && materialFamily(c.material) === wants ? 0 : 1);
  return offersFrom(orgId, [...ranked].sort((a, b) => fits(a) - fits(b)), 4);
}

/** What a scan at the printer says: one spool, several to choose from, or none, never a dead end. */
async function heardScan(orgId: string, state: ChangeState, machineId: string, code: string): Promise<Answer> {
  const label = await platform().resolvables.resolve(orgId, code, { surface: "scan" }).catch(() => null);
  const own = label?.outcome === "resolved" ? label.candidate : null;
  const all = await everySpool(orgId);
  // A barcode can also name the filament type's own record: then the spools of it are found by the code itself.
  const labelled = own ? matchSpools(all, own.entity_id) : null;
  const found = labelled?.spools.length ? labelled : matchSpools(all, code);
  // A maker's barcode is the same on every spool of it: the one that is open is the one in hand.
  const open = found.spools.filter((s) => s.state === "open");
  const one = found.spools.length === 1 ? found.spools[0]! : found.by === "barcode" && open.length === 1 ? open[0]! : null;
  const facts = one ? await factsOf(orgId, one.id, one.where ?? null) : null;
  if (facts) return { kind: "spool", spool: facts };
  if (found.spools.length) {
    return { kind: "offers", spools: await offersFrom(orgId, rankRecent(found.spools, machineId), 4), words: `${countOf(found.spools.length, "spool")} ${found.spools.length === 1 ? "has" : "have"} that code. Which one is it?` };
  }
  const words = own && own.entity_kind !== THING_KIND && !own.entity_kind.endsWith(":item") ? `That is ${own.label}, not a spool.` : "No spool here has that code. Pick one, scan its own label, or say it is not in Cobblr yet.";
  return { kind: "offers", spools: await likely(orgId, machineId, state.waiting, state.old?.id ?? null), words };
}

// ── Starting ────────────────────────────────────────────────────────────

export interface StartInput {
  machineId: string;
  mode: Mode;
  partId?: string | null;
  slot?: string | null;
  /** A temperature a person named, for this heat only. */
  temperature?: number | null;
}

interface Prepared {
  start: Start;
  reading: Reading;
  connectionId: string;
  serial: string;
  machineId: string;
}

async function openChange(db: Db, connectionId: string, serial: string): Promise<Row | null> {
  return (await db.selectFrom("digifab_filament_changes").selectAll().where("connection_id", "=", connectionId).where("serial", "=", serial).where("closed_at", "is", null).executeTakeFirst()) ?? null;
}

/** The external holder's slot on this printer: "1" with no AMS, the one after the last tray with one. */
async function externalSlot(db: Db, connectionId: string, serial: string, report: Record<string, unknown> | null): Promise<string> {
  const read = readTrays(report).find((t) => t.source === "ext")?.slot;
  if (read) return read;
  const row = await db.selectFrom("digifab_tray_readings").select("slot").where("connection_id", "=", connectionId).where("serial", "=", serial).where("source", "=", "ext").executeTakeFirst();
  return row?.slot ?? "1";
}

/** Everything a change starts from, or the reason it cannot, before anything is sent. */
async function prepare(orgId: string, db: Db, i: StartInput, deps: ChangeDeps): Promise<Prepared | { error: string }> {
  const machine = await platform().entities.lookup(orgId, MACHINE_KIND, i.machineId).catch(() => null);
  if (!machine) return { error: "That printer is not there." };
  const name = machine.title;
  const byHand = "Change it at the printer, then say which spool is on it on the printer's page.";
  const link = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id"]).where("machine_id", "=", i.machineId).orderBy("created_at").executeTakeFirst();
  if (!link) return { error: `${name} is not linked to a connection, so Cobblr cannot heat it. ${byHand}` };
  const { connection_id: connectionId, remote_device_id: serial } = link;
  const printer = await deps.printer(db, orgId, connectionId, serial);
  if ("refused" in printer) return { error: `${name}: ${printer.refused} ${byHand}` };
  const model = normaliseModel(printer.model);
  if (!CHANGE_PROVEN_MODELS.includes(model)) return { error: `Changing filament from here has not been shown to work on ${withArticle(printer.model || "printer of this kind")} yet, so Cobblr does not start it on ${name}. ${byHand}` };
  const locked = printer.firmwareRefusal(name);
  if (locked) return { error: locked };
  const held = await machineHoldRefusal(db, connectionId, serial);
  if (held) return { error: held };
  const { report } = await reportOf(db, connectionId, serial);
  const ext = await externalSlot(db, connectionId, serial, report);
  if (i.slot && i.slot !== ext) return { error: `Slot ${i.slot} of ${name} is in the AMS, which changes its own filament. Swap the spool there, then say which one it is on the slot's page.` };
  const feeding = activeSlot(report);
  if (feeding && feeding !== ext) return { error: `${name} has the filament of AMS slot ${feeding} in its head. Unload that one first; this changes the spool on the outside holder.` };
  const reading = await readingOf(db, connectionId, serial, deps.now());
  const nozzleMax = HEATER_LIMITS[model]?.nozzle ?? 0;
  if (i.temperature != null && (!Number.isInteger(i.temperature) || i.temperature < MIN_FILAMENT_TEMP || i.temperature > nozzleMax)) return { error: `A filament change heats to ${MIN_FILAMENT_TEMP} to ${nozzleMax} °C on ${name}.` };
  const named = (s: SpoolFacts | null, unnamed: string): SpoolFacts | null =>
    i.temperature != null ? { ...(s ?? { id: null, name: unnamed, material: null, color: null }), range: [i.temperature, i.temperature] } : s;
  const here = (await loadedOn(orgId, i.machineId)).find((l) => l.slot === ext);
  let old = here ? await factsOf(orgId, here.partId) : null;
  let next = i.partId ? await factsOf(orgId, i.partId) : null;
  if (i.partId && !next) return { error: "That spool is not there." };
  if (i.mode === "unload" || i.mode === "change") old = named(old, "the filament");
  if (i.mode === "load") next = next ? named(next, "the new filament") : null;
  const job = i.mode === "unload" ? null : await db.selectFrom("digifab_jobs").select("material_type").where("connection_id", "=", connectionId).where("target_device", "=", serial).where("status", "=", "queued").where("material_type", "is not", null)
    .orderBy("priority", "desc").orderBy("created_at").executeTakeFirst();
  const waiting = job?.material_type ?? null;
  return {
    start: { mode: i.mode, slot: ext, printer: { name, nozzleMax }, old, next, waiting, loadAt: i.mode === "load" ? i.temperature ?? null : null, offers: i.mode === "unload" || next ? [] : await likely(orgId, i.machineId, waiting, old?.id ?? null) },
    reading, connectionId, serial, machineId: i.machineId,
  };
}

/** What a start would do, in words: the printer, the old spool and the new one, and how hot. Moves nothing. */
export async function planOfChange(orgId: string, i: StartInput, deps: ChangeDeps = realDeps): Promise<{ title: string; lines: string[] } | { error: string }> {
  const db = (await platform().tenants.getDb(orgId)) as Db;
  const p = await prepare(orgId, db, i, deps);
  if ("error" in p) return p;
  const why = cannotStart(p.start, p.reading);
  if (why) return { error: why };
  const { printer, old, next } = p.start;
  const heat = (s: SpoolFacts | null) => { const h = heatFor(s, printer); return h.ok ? `${h.temperature} °C` : "asked before anything heats"; };
  // No grams: they change with every print, and a card that reads differently at the yes runs nothing.
  const told = (s: SpoolFacts) => [s.name, s.material && !s.name.toLowerCase().includes(s.material.toLowerCase()) ? s.material : null].filter(Boolean).join(", ");
  const lines = [`Printer: ${printer.name}`];
  if (i.mode !== "load") lines.push(`Comes out: ${old ? `${told(old)} (${heat(old)})` : "not recorded, so its material is asked first"}`);
  if (i.mode !== "unload") lines.push(`Goes in: ${next ? `${told(next)} (${heat(next)})` : "asked at the printer"}`);
  lines.push("A person has to be at the printer to pull the old one out and push the new one in.");
  return { title: i.mode === "unload" ? `Unload ${printer.name}` : i.mode === "load" ? `Load ${printer.name}` : `Change the filament on ${printer.name}`, lines };
}

export type Started = { ok: true; id: string; summary: string } | { ok: false; error: string };

/** Begin a change. One that is already open is kept, and a spool said with this call goes into it. */
export async function startChange(orgId: string, i: StartInput, userId: string | null, deps: ChangeDeps = realDeps): Promise<Started> {
  const db = (await platform().tenants.getDb(orgId)) as Db;
  const p = await prepare(orgId, db, i, deps);
  if ("error" in p) return { ok: false, error: p.error };
  const name = p.start.printer.name;
  const under = async (row: Row): Promise<Started> => {
    if (p.start.next && row.state.next?.id !== p.start.next.id && takesASpool(row.state)) await advance(orgId, db, row.id, { kind: "spool", spool: p.start.next }, deps);
    return { ok: true, id: row.id, summary: `A change of filament on ${name} is already under way. Nothing was sent twice.` };
  };
  let open = await openChange(db, p.connectionId, p.serial);
  // One that only asks which spool went in gives way to a change a person starts.
  if (open?.state.mode === "record" && i.mode !== "record" && !open.state.sending) {
    await advance(orgId, db, open.id, { kind: "pressed", id: `${open.state.step}:${open.state.round}:stop` }, deps);
    open = await openChange(db, p.connectionId, p.serial);
  }
  if (open) return under(open);
  const first = begin(p.start, p.reading);
  if (first.state.step === "refused") return { ok: false, error: first.state.said ?? "It could not start." };
  const row = await insert(db, p, first.state, userId, deps);
  if (!row) {
    const theirs = await openChange(db, p.connectionId, p.serial);
    return theirs ? under(theirs) : { ok: false, error: "Another change just ended. Try again." };
  }
  await drive(orgId, db, row.id, null, first.command, deps);
  const now = await db.selectFrom("digifab_filament_changes").selectAll().where("id", "=", row.id).executeTakeFirstOrThrow();
  if (now.state.step === "gave-up" && now.state.sentAt === null) {
    const why = now.state.note ?? "The printer refused it.";
    return { ok: false, error: `${why} The change stays open on ${name}'s page, where it can be tried again or stopped.` };
  }
  return { ok: true, id: row.id, summary: whereItStands(now.state) };
}

async function insert(db: Db, p: Prepared, state: ChangeState, userId: string | null, deps: ChangeDeps): Promise<Row | null> {
  return (await db.insertInto("digifab_filament_changes").values({
    machine_id: p.machineId, connection_id: p.connectionId, serial: p.serial, slot: p.start.slot, step: state.step, state: JSON.stringify(state),
    sending_at: state.sending ? new Date(deps.now()) : null, asked: null, started_by: userId, closed_at: null,
  }).onConflict((oc) => oc.columns(["connection_id", "serial"]).where("closed_at", "is", null).doNothing()).returningAll().executeTakeFirst()) ?? null;
}

/** One sentence for an assistant or a toast. */
export function whereItStands(s: ChangeState): string {
  if (s.said) return s.said;
  const p = s.printer.name;
  if (s.step === "unloading") return `${p} is heating up to let go of ${s.old?.name ?? "the old filament"}. Cobblr says when to pull it out.`;
  if (s.step === "feeding") return `${p} is pulling ${s.next?.name ?? "the new filament"} in.`;
  const q = questionFor(s, { now: s.enteredAt, live: false, state: "", printError: 0, hms: [], inHead: null, amsStatus: null, nozzle: null, target: null, tray: null, autoConfirm: false });
  return q ? `${p} waits for a person: ${q.sentence}` : `The change of filament on ${p} is under way.`;
}

// ── Moving a stored change ──────────────────────────────────────────────

/** The printer is being talked to right now; the same answer works a moment later. */
export class ChangeBusy extends Error {
  constructor() { super("Cobblr is talking to the printer. Press it again in a moment."); }
}

/** Take a change on from what the printer reads now, and from an answer when there is one. */
export const advance = (orgId: string, db: Db, id: string, answer: Answer | null = null, deps: ChangeDeps = realDeps): Promise<Row | null> =>
  drive(orgId, db, id, answer, null, deps);

async function drive(orgId: string, db: Db, id: string, answer: Answer | null, command: Command | null, deps: ChangeDeps): Promise<Row | null> {
  let said = answer;
  let result: Answer | null = null;
  let mine = command;
  // Each turn is one rule; a change has far fewer rules in a row than this.
  for (let turn = 0; turn < 20; turn++) {
    const row = await db.selectFrom("digifab_filament_changes").selectAll().where("id", "=", id).executeTakeFirst();
    if (!row) return null;
    if (mine) {
      result = await carryOut(orgId, db, row, mine, deps);
      mine = null;
      continue;
    }
    const { state } = row;
    let now: Answer | null = result ?? said;
    if (state.sending && !result) {
      if (deps.now() - (row.sending_at?.getTime() ?? 0) < ABANDONED_MS) {
        if (said) throw new ChangeBusy();
        return row;
      }
      // Writing down is safe to do again; a command to the printer is not, so its reading decides.
      now = state.sending.kind === "record"
        ? { kind: "recorded", ok: false, failed: "record", words: "Writing it down was interrupted." }
        : { kind: "sent", ok: false, noAnswer: true, detail: "The printer did not answer." };
    }
    if (row.closed_at && !state.sending) { await keepQuestion(orgId, db, row, null, deps); return row; }
    const next = step(state, await readingOf(db, row.connection_id, row.serial, deps.now()), now);
    let kept = row;
    if (next.command || !isDeepStrictEqual(next.state, state)) {
      const saved = await db.updateTable("digifab_filament_changes").set({
        step: next.state.step, state: JSON.stringify(next.state), version: row.version + 1, updated_at: new Date(deps.now()),
        ...(next.command ? { sending_at: new Date(deps.now()) } : next.state.sending ? {} : { sending_at: null }),
        ...(isFinal(next.state) && !row.closed_at ? { closed_at: new Date(deps.now()) } : {}),
      }).where("id", "=", id).where("version", "=", row.version).returningAll().executeTakeFirst();
      if (!saved) continue;
      kept = saved;
    }
    if (now === said) said = null;
    if (now === result) result = null;
    if (next.command) { mine = next.command; continue; }
    if (said) continue;
    await keepQuestion(orgId, db, kept, next.question, deps);
    return kept;
  }
  return null;
}

async function carryOut(orgId: string, db: Db, row: Row, command: Command, deps: ChangeDeps): Promise<Answer> {
  if (command.kind === "record") {
    try { return await writeDown(orgId, db, row, command, deps); }
    catch (e) {
      platform().health.notePassFailure(CHANGE_PASS, orgId, e);
      return { kind: "recorded", ok: false, failed: "record", words: (e as Error).message };
    }
  }
  try {
    const printer = await deps.printer(db, orgId, row.connection_id, row.serial);
    if ("refused" in printer) return { kind: "sent", ok: false, noAnswer: false, detail: printer.refused };
    if (command.kind !== "cool") {
      const held = await machineHoldRefusal(db, row.connection_id, row.serial);
      if (held) return { kind: "sent", ok: false, noAnswer: false, detail: held };
    }
    const sent = await printer.send(cloudCommandFor(command));
    return { kind: "sent", ok: sent.ok, noAnswer: sent.ok ? false : sent.noAnswer === true, detail: sent.detail ?? null };
  } catch (e) {
    platform().health.notePassFailure(CHANGE_PASS, orgId, e);
    return { kind: "sent", ok: false, noAnswer: true, detail: (e as Error).message };
  }
}

function cloudCommandFor(c: Exclude<Command, { kind: "record" }>): CloudCommand {
  switch (c.kind) {
    case "unload": return { kind: "unload_filament", temperature: c.temperature };
    case "load": return { kind: "load_filament", temperature: c.temperature, from: c.from };
    case "retry": return { kind: "filament_answer", answer: "retry" };
    case "done": return { kind: "filament_answer", answer: "done" };
    case "cool": return { kind: "nozzle_temp", value: 0 };
  }
}

/** The printer's own setting for its outside holder, from the spool, or why there is none to give. */
export function settingFor(spool: SpoolFacts, printer: ChangeState["printer"]): Extract<CloudCommand, { kind: "set_filament" }> | null {
  const material = materialFamily(spool.material);
  const color = normalizeColour(spool.color);
  const heat = heatFor(spool, printer);
  if (!material || !GENERIC_FILAMENT[material] || !color || !heat.ok) return null;
  const low = spool.range && spool.range[0] >= MIN_FILAMENT_TEMP && spool.range[0] < heat.temperature ? Math.round(spool.range[0]) : heat.temperature - 30;
  return { kind: "set_filament", material, color, range: [low, heat.temperature] };
}

/** The end of a change, in order: the printer's own setting, then the record. The record is not touched when the printer refused. */
async function writeDown(orgId: string, db: Db, row: Row, command: Extract<Command, { kind: "record" }>, deps: ChangeDeps): Promise<Answer> {
  const s = row.state;
  const p = s.printer.name;
  const userId = row.started_by;
  const goHome = async (): Promise<boolean> => {
    const here = (await loadedOn(orgId, row.machine_id)).filter((l) => l.slot === row.slot);
    for (const l of here) await platform().placement.returnHome({ orgId, containee: { kind: THING_KIND, id: l.partId }, placedBy: userId, via: VIA });
    await releaseAnswer(db, row.machine_id, row.slot);
    return here.length > 0;
  };
  const askWhich = async () => {
    const tray = (await readingOf(db, row.connection_id, row.serial, deps.now())).tray;
    await askAbout(db, row.machine_id, row.slot, { type: tray?.type ?? null, color: tray?.color ?? null });
  };

  if (command.what === "out") {
    const went = await goHome();
    const { inHead } = await readingOf(db, row.connection_id, row.serial, deps.now());
    if (inHead === 1) await askWhich();
    return { kind: "recorded", ok: true, words: `${went && s.old?.id ? `${s.old.name} was taken off ${p} in the record.` : `${p} has no spool recorded on it.`}${inHead === 1 ? " There is filament in it that nobody has named, and Cobblr asks which." : ""}` };
  }

  const next = s.next;
  if (!next) return { kind: "recorded", ok: false, failed: "record", words: "Nobody said which spool went in." };
  let setting = "";
  const wanted = settingFor(next, s.printer);
  if (command.onPrinter && wanted) {
    const printer = await deps.printer(db, orgId, row.connection_id, row.serial);
    const sent: CommandResult = "refused" in printer ? { ok: false, noAnswer: false, detail: printer.refused } : await printer.send(wanted);
    if (!sent.ok) return { kind: "recorded", ok: false, failed: "printer", words: sent.detail ?? "The printer did not answer." };
    // What Cobblr set itself is not news: the slot's own follow would otherwise ask which spool it is.
    await db.updateTable("digifab_tray_readings").set({
      tray_type: wanted.material, tray_color: wanted.color.toUpperCase(), pending_type: null, pending_color: null, pending_present: null, pending_since: null, pending_chain_id: null, pending_live: null, changed_at: new Date(deps.now()),
    }).where("connection_id", "=", row.connection_id).where("serial", "=", row.serial).where("slot", "=", row.slot).execute();
    setting = ` ${p} is set to ${[nameColour(wanted.color), wanted.material].filter(Boolean).join(" ")}.`;
  } else if (command.onPrinter && next.id) {
    setting = ` The colour and material were not set on ${p}, because the record does not say both. Set them on the printer.`;
  } else if (s.mode === "record" && !s.recording?.printerDone && next.id) {
    setting = ` The colour and material were not set on ${p}, because it is printing. Set them on the printer when it is done.`;
  }
  if (!next.id) {
    await goHome();
    await askWhich();
    return { kind: "recorded", ok: true, words: `${s.old?.id ? `${s.old.name} was taken off ${p} in the record. ` : ""}The new spool is not in Cobblr yet: add it, then say it is on ${p}, slot ${row.slot}.` };
  }
  const loaded = normaliseActionResult(await platform().actions.invoke("digifab:load-on-printer", {
    orgId, userId, args: { machine_id: row.machine_id, part_id: next.id, slot: row.slot },
    event: { name: "digifab.filament.changed", payload: { change_id: row.id }, actor: { user_id: userId, display_name: null, auth_method: userId ? "session" : "system" }, timestamp: new Date(deps.now()).toISOString(), trigger_type: "user-invoked" },
  }), "digifab:load-on-printer");
  if (!loaded.ok) return { kind: "recorded", ok: false, failed: "record", printerDone: command.onPrinter && !!wanted, words: loaded.error ?? "The record was not changed." };
  const back = s.old?.id && s.old.id !== next.id ? ` ${s.old.name} went back to where it is kept.` : "";
  return { kind: "recorded", ok: true, words: `${next.name} is on ${p}.${back}${setting}` };
}

// ── The question in the room ────────────────────────────────────────────

/** Absent on a server that has no question screens yet: the printer's page still asks. */
const rooms = (): PlatformRoomQuestions | undefined => (platform() as unknown as { roomQuestions?: PlatformRoomQuestions }).roomQuestions;
const keyOf = (id: string) => `filament-change:${id}`;

/** The most a screen in the room shows as a second line. The printer's page shows all of it. */
const DETAIL_MAX = 300;
/** Whole sentences up to that length: a printer's own refusal can be long. */
export function detailForRoom(detail: string | null): string | null {
  if (!detail || detail.length <= DETAIL_MAX) return detail;
  const end = detail.slice(0, DETAIL_MAX).lastIndexOf(". ");
  return end > 0 ? detail.slice(0, end + 1) : short(detail, DETAIL_MAX);
}

/** The room holds exactly the question that stands: asked once per wording, taken back when it is over. */
async function keepQuestion(orgId: string, db: Db, row: Row, q: Question | null, deps: ChangeDeps): Promise<void> {
  const wanted = q && !row.state.quiet && !row.closed_at ? JSON.stringify([q.sentence, q.detail, q.answers]) : null;
  if (wanted === row.asked) return;
  const room = rooms();
  if (!room) return;
  try {
    if (q && wanted) {
      await room.ask({
        orgId, key: keyOf(row.id), source: SOURCE, subject: { kind: MACHINE_KIND, id: row.machine_id, name: row.state.printer.name },
        sentence: q.sentence, detail: detailForRoom(q.detail), answers: q.answers, scan: q.scan ? "filament-spool" : null, urgency: q.urgency, expiresAt: new Date(deps.now() + q.seconds * 1000),
      });
    } else await room.withdraw(orgId, keyOf(row.id));
    await db.updateTable("digifab_filament_changes").set({ asked: wanted }).where("id", "=", row.id).execute();
  } catch (e) {
    // Asked again at the next report.
    platform().health.notePassFailure("digifab.filament-change-question", orgId, e);
  }
}

async function heardFromRoom(q: OpenRoomQuestion, outcome: RoomQuestionOutcome, deps: ChangeDeps): Promise<void> {
  const id = q.key.startsWith("filament-change:") ? q.key.slice("filament-change:".length) : "";
  if (!id || outcome.state === "withdrawn") return;
  const db = (await platform().tenants.getDb(q.orgId)) as Db;
  // The room closed it, so whatever stands after this is asked anew.
  await db.updateTable("digifab_filament_changes").set({ asked: null }).where("id", "=", id).execute();
  if (outcome.state !== "answered") { await advance(q.orgId, db, id, { kind: "expired", id: q.answers[0]?.id ?? "" }, deps); return; }
  await answerChange(q.orgId, id, { answerId: outcome.answerId, scanned: outcome.scanned, userId: outcome.by.userId }, deps);
}

export interface Given { answerId?: string | null; scanned?: string | null; partId?: string | null; userId?: string | null }

/** A person's answer, from the room, the printer's page or a scan. */
export async function answerChange(orgId: string, id: string, given: Given, deps: ChangeDeps = realDeps): Promise<Row | null> {
  const db = (await platform().tenants.getDb(orgId)) as Db;
  const row = await db.selectFrom("digifab_filament_changes").selectAll().where("id", "=", id).executeTakeFirst();
  if (!row || row.closed_at) return row ?? null;
  // Filament that went in on its own was started by nobody: whoever names the spool is who put it there in the record.
  if (!row.started_by && given.userId) await db.updateTable("digifab_filament_changes").set({ started_by: given.userId }).where("id", "=", id).where("started_by", "is", null).execute();
  let answer: Answer | null = null;
  if (given.answerId) answer = { kind: "pressed", id: given.answerId };
  else if (given.partId) {
    const spool = await factsOf(orgId, given.partId);
    answer = spool ? { kind: "spool", spool } : null;
  } else if (given.scanned) answer = await heardScan(orgId, row.state, row.machine_id, given.scanned);
  return advance(orgId, db, id, answer, deps);
}

/** What the printer's page and an assistant call the answers of the old "done or retry" action. */
const IN_OTHER_WORDS = { done: "came-out", retry: "heat-again" } as const;

/** The unload, load and done-or-retry actions on a printer Cobblr guides: the same change, the same questions.
 *  Null when this printer is not one of those, or the ask is not about its outside holder. */
export async function guideFilament(ask: FilamentAsk, deps: ChangeDeps = realDeps): Promise<FilamentGuided | null> {
  const db = (await platform().tenants.getDb(ask.orgId)) as Db;
  const { connectionId, deviceId: serial } = ask;
  const link = await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", connectionId).where("remote_device_id", "=", serial).executeTakeFirst();
  const open = await openChange(db, connectionId, serial);
  if (ask.kind === "answer") {
    // A change that only asks which spool went in has nothing to do with a print waiting on its AMS.
    if (!open || open.state.mode === "record" || !ask.answer) return null;
    const q = questionFor(open.state, await readingOf(db, connectionId, serial, deps.now()));
    const answer = q?.answers.find((a) => a.id.endsWith(`:${IN_OTHER_WORDS[ask.answer!]}`));
    if (!answer) return { ok: false, error: whereItStands(open.state) };
    const row = await advance(ask.orgId, db, open.id, { kind: "pressed", id: answer.id }, deps);
    return { ok: true, summary: whereItStands((row ?? open).state) };
  }
  const printer = await deps.printer(db, ask.orgId, connectionId, serial);
  if ("refused" in printer) return null;
  const { report } = await reportOf(db, connectionId, serial);
  const outside = await externalSlot(db, connectionId, serial, report);
  // What an AMS fed is taken back by the AMS, as before.
  const fed = activeSlot(report);
  const amsFed = ask.kind === "unload" && fed !== null && fed !== outside;
  if (link && !amsFed && CHANGE_PROVEN_MODELS.includes(normaliseModel(printer.model))) {
    const started = await startChange(ask.orgId, { machineId: link.machine_id, mode: ask.kind, temperature: ask.temperature ?? null }, ask.userId, deps);
    return started.ok ? { ok: true, summary: started.summary } : started;
  }
  if (ask.temperature != null) return null;
  // Not guided, and nobody named a temperature: the spool recorded there says it, and nothing is guessed.
  const slot = amsFed ? fed : outside;
  const here = link ? (await loadedOn(ask.orgId, link.machine_id)).find((l) => l.slot === slot) : undefined;
  const heat = heatFor(here ? await factsOf(ask.orgId, here.partId) : null, { name: "The printer", nozzleMax: HEATER_LIMITS[normaliseModel(printer.model)]?.nozzle ?? 0 });
  if (heat.ok) return { temperature: heat.temperature };
  if (amsFed) return null;
  return { ok: false, error: heat.why === "too-hot" ? heat.words : "Say the temperature: Cobblr does not know which material this is, and does not guess." };
}

// ── What wakes it ───────────────────────────────────────────────────────

/** Filament that went in on its own: when the head was last seen empty, and since when it is full. */
const heads = new Map<string, { emptyAt: number | null; fullSince: number | null; done: boolean }>();
const WATCHING_MS = 5 * 60_000;
const IN_FOR_MS = 20_000;

/** A report arrived. An open change moves on; filament that went in without one is asked about. Never breaks telemetry. */
export async function noteFilamentReport(orgId: string, db: Db, connId: string, serial: string, report: Record<string, unknown>, deps: ChangeDeps = realDeps): Promise<void> {
  if (num(report.hw_switch_state) === null) return;
  try {
    const open = await openChange(db, connId, serial);
    if (open) {
      heads.delete(`${connId}:${serial}`);
      await advance(orgId, db, open.id, null, deps);
      return;
    }
    await noticeInsertion(orgId, db, connId, serial, report, deps);
  } catch (e) {
    console.warn(`[digifab] the filament change on ${serial} did not move:`, (e as Error).message);
  }
}

async function noticeInsertion(orgId: string, db: Db, connId: string, serial: string, report: Record<string, unknown>, deps: ChangeDeps): Promise<void> {
  const key = `${connId}:${serial}`;
  const now = deps.now();
  const reading = readingFrom(report, new Date(now), now, false);
  if (reading.inHead === 0) { heads.set(key, { emptyAt: now, fullSince: null, done: false }); return; }
  const head = heads.get(key);
  if (!head || head.done || head.emptyAt === null) return;
  if (head.fullSince === null) {
    // Full after a gap says it is in, not when it went in.
    if (now - head.emptyAt > WATCHING_MS || isPrinting(reading)) { head.done = true; return; }
    head.fullSince = now;
    return;
  }
  if (now - head.fullSince < IN_FOR_MS) return;
  head.done = true;
  const link = await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", connId).where("remote_device_id", "=", serial).executeTakeFirst();
  if (!link) return;
  const p = await prepare(orgId, db, { machineId: link.machine_id, mode: "record" }, deps);
  if ("error" in p || p.serial !== serial || p.connectionId !== connId) return;
  const first = begin(p.start, p.reading);
  const row = await insert(db, p, first.state, null, deps);
  if (row) await drive(orgId, db, row.id, null, first.command, deps);
}

export function registerFilamentChange(deps: ChangeDeps = realDeps): void {
  onFilamentAsk((ask) => guideFilament(ask, deps));
  rooms()?.onOutcome(SOURCE, (q, outcome) => heardFromRoom(q, outcome, deps));
}

/** An open change goes on after a restart, and while its printer says nothing. */
export function registerFilamentChangeSweep(): void {
  // SAYS-WHY: every move is on the change itself, which the printer's page shows step by step; a pass with none open writes nothing.
  platform().sweeps.register(narrowSweep({
    name: "digifab.filament-change",
    module: "digifab",
    everyMs: 30_000,
    firstAfterMs: 15_000,
    visit: async ({ orgId, db }) => {
      const open = await (db as Db).selectFrom("digifab_filament_changes").select("id").where((eb) => eb.or([eb("closed_at", "is", null), eb("sending_at", "is not", null)])).execute();
      for (const { id } of open) {
        await advance(orgId, db as Db, id).catch((e: unknown) => platform().health.notePassFailure("digifab.filament-change", orgId, e));
      }
    },
  }, async ({ db }) => !!await (db as Db).selectFrom("digifab_filament_changes").select("id").where((eb) => eb.or([eb("closed_at", "is", null), eb("sending_at", "is not", null)])).limit(1).executeTakeFirst()));
}

// ── The page and an assistant ───────────────────────────────────────────

export async function viewOfMachine(orgId: string, db: Db, machineId: string, now = Date.now()) {
  const link = await db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id"]).where("machine_id", "=", machineId).orderBy("created_at").executeTakeFirst();
  const row = await db.selectFrom("digifab_filament_changes").selectAll().where("machine_id", "=", machineId).orderBy("created_at", "desc").limit(1).executeTakeFirst();
  const reading = link ? await readingOf(db, link.connection_id, link.remote_device_id, now) : null;
  const printer = (await platform().entities.lookup(orgId, MACHINE_KIND, machineId).catch(() => null))?.title ?? "That printer";
  const s = row?.state;
  const q = s && reading ? questionFor(s, reading) : null;
  return {
    printer: { id: machineId, name: printer },
    slot: link ? await externalSlot(db, link.connection_id, link.remote_device_id, null) : "1",
    linked: !!link,
    auto_confirm: reading?.autoConfirm ?? false,
    heat: reading?.live ? { nozzle: reading.nozzle, target: reading.target } : null,
    reachable: reading?.live ?? false,
    change: row && s ? {
      id: row.id, mode: s.mode, step: s.step, open: !row.closed_at, busy: !!s.sending,
      steps: progress(s), old: s.old?.name ?? null, next: s.next?.name ?? null, takes_a_spool: !row.closed_at && takesASpool(s),
      // A nozzle that heats can be stopped whether or not anything is asked.
      stop_id: !row.closed_at && !s.sending ? `${s.step}:${s.round}:stop` : null,
      waits_for_a_person: !!q, question: q ? { sentence: q.sentence, detail: q.detail, answers: q.answers, scan: q.scan } : null,
      says: whereItStands(s), started_at: new Date(row.created_at).toISOString(), ended_at: row.closed_at ? new Date(row.closed_at).toISOString() : null,
    } : null,
  };
}

export async function autoConfirmOf(db: Db, connectionId: string, serial: string): Promise<boolean> {
  return (await db.selectFrom("digifab_device_settings").select("auto_confirm_filament").where("connection_id", "=", connectionId).where("remote_device_id", "=", serial).executeTakeFirst())?.auto_confirm_filament === true;
}

export async function setAutoConfirm(db: Db, connectionId: string, serial: string, on: boolean): Promise<void> {
  await db.insertInto("digifab_device_settings")
    .values({ connection_id: connectionId, remote_device_id: serial, camera_url: null, grid_x: null, grid_y: null, sort_order: null, hour_rate: null, hour_rate_currency: null, timelapse: null, camera_watch: null, auto_confirm_filament: on })
    .onConflict((oc) => oc.columns(["connection_id", "remote_device_id"]).doUpdateSet({ auto_confirm_filament: on, updated_at: new Date() })).execute();
}
