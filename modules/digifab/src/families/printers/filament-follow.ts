// The printer keeps its own Loaded filament (#9953).
//
// A printer's report says what is in each tray. When a tray CHANGES, the
// spool Cobblr has placed on the printer follows it: an empty tray sends its
// spool home; a new type and colour finds the spool that matches it (one
// candidate: it is loaded; several: the owner is asked, newest opened first;
// none: the owner is told to add it). The first reading of a slot is only
// remembered, so switching this on never moves anything by itself.
//
// followTrays is the rule, over ports (what was read last, what is loaded, how
// to move a spool, how to ask); followPrinterFilament binds it to the tenant.

import { platform } from "@cobblr/platform-contract";
import { nameColour } from "@cobblr/platform-contract/colour";
import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { readTrays, nearColor, type TrayReading } from "./bambu/tray-reading.js";
import { loadedOn, MACHINE_KIND } from "./loaded-spools.js";
import { answerHolds, askAbout, claimSettled, closeOpen, isAmsSlot, lastLoadedHere, lastLoadedSlots, releaseAnswer, standingAnswers, type OpenQuestion } from "./slot-questions.js";
import { purgeOnLoad } from "./purge-prime.js";
import { loadedSpoolsForMachine } from "./api/printing-profiles.js";

const THING_KIND = "inventory:part";
export const SPOOL_INSTANCE_KIND = "filament:item";
const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

/** A spool that could be what a tray now holds. */
export interface Candidate {
  id: string;
  name: string;
  material: string | null;
  color: string | null;
  /** The spool's own "sealed" | "open" | "empty". */
  state: string | null;
  gramsLeft: number | null;
  /** When it was last opened or touched, ISO; null when unknown. */
  opened: string | null;
  /** The machine it is loaded on now, when it is on one. */
  onMachine: string | null;
  /** When it was last said to be on THIS printer, ISO: "the last ones loaded there". */
  lastHere?: string | null;
  /** The slot it was last said to be in on THIS printer. */
  lastSlot?: string | null;
  /** What tells identical spools apart: the number to write on it, its barcode, what a full one weighs, where it is. */
  assetId?: number | null;
  upc?: string | null;
  fullG?: number | null;
  where?: string | null;
  /** The spool's own photo, when it has one. */
  image?: string | null;
}

export interface Question {
  slot: string;
  type: string;
  color: string | null;
  /** Why it is asked: a tray that changed, or a print whose file named another filament. */
  why: "tray" | "print";
  candidates: Candidate[];
  /** At least one candidate agrees with the colour the printer is set to. When
   *  none does, the words say so: the colour is a setting, not a sensor. */
  colorMatched: boolean;
  /** Something is in the tray but the printer has not been told what (a tray that is present with no type set). */
  undefinedTray?: boolean;
}

export interface FollowPorts {
  previous(): Promise<Map<string, { type: string | null; color: string | null; present?: boolean | null }>>;
  remember(readings: TrayReading[]): Promise<void>;
  /** The printer has at least this many slots (an AMS makes it four or five). */
  ensureSlots(n: number): Promise<void>;
  loaded(): Promise<Array<{ slot: string; partId: string; material: string | null; color: string | null }>>;
  unload(partId: string): Promise<void>;
  load(partId: string, slot: string): Promise<void>;
  candidates(type: string, color: string | null): Promise<Candidate[]>;
  ask(q: Question): Promise<void>;
  /** The answers a person gave that still stand, by slot. */
  standing?(): Promise<Map<string, { partId: string; material: string | null }>>;
  /** The slot read empty or changed material: its answer binds no more. */
  release?(slot: string): Promise<void>;
  /** The slot's question is moot: it read empty, or one spool fits. */
  closeQuestion?(slot: string, how: "cleared" | "matched"): Promise<void>;
  /** After a report: send the cards whose reading has stood still. */
  settle?(): Promise<void>;
  /** A spool just loaded: the printer purges some of it (purge-prime.ts). */
  purge?(partId: string, slot: string): Promise<void>;
}

export type Move =
  | { kind: "remembered"; slot: string }
  | { kind: "unloaded"; slot: string; partId: string }
  | { kind: "loaded"; slot: string; partId: string }
  | { kind: "asked"; slot: string; candidates: number };

/** Does a loaded spool (or a candidate) agree with what the tray says? */
export function agrees(spool: { material: string | null; color: string | null }, tray: { type: string | null; color: string | null }): boolean {
  if (!tray.type) return false;
  if (norm(spool.material) !== norm(tray.type)) return false;
  return !tray.color || !spool.color || nearColor(spool.color, tray.color) || norm(spool.color).replace(/^#/, "") === norm(tray.color).replace(/^#/, "");
}

/** The spools a tray could hold, in the order to offer them. A spool that is
 *  empty or used up is never offered. One loaded on another printer comes
 *  after any that are not on a printer at all: it is only a candidate when
 *  nothing free matches. Open before sealed, then newest opened first. */
export function rankCandidates(tray: { type: string; color: string | null }, spools: readonly Candidate[], thisMachine: string): Candidate[] {
  const fits = spools.filter((s) => s.state !== "empty" && s.gramsLeft !== 0 && agrees(s, tray));
  const free = fits.filter((s) => !s.onMachine || s.onMachine === thisMachine);
  const pool = free.length ? free : fits;
  const open = (s: Candidate) => (s.state === "open" ? 0 : 1);
  return [...pool].sort((a, b) => open(a) - open(b) || (Date.parse(b.opened ?? "") || 0) - (Date.parse(a.opened ?? "") || 0) || a.name.localeCompare(b.name));
}

/** Every spool a person might mean when nothing says what it is: the ones last on this printer first, then the
 *  most recently used or opened anywhere, open before sealed, and one on another printer last. */
export function rankRecent(spools: readonly Candidate[], thisMachine: string): Candidate[] {
  const key = (s: Candidate) => [!s.onMachine || s.onMachine === thisMachine ? 0 : 1, s.lastHere ? 0 : 1, s.state === "open" ? 0 : 1] as const;
  return spools.filter((s) => s.state !== "empty" && s.gramsLeft !== 0).sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    return (Date.parse(b.lastHere ?? "") || 0) - (Date.parse(a.lastHere ?? "") || 0) || (Date.parse(b.opened ?? "") || 0) - (Date.parse(a.opened ?? "") || 0) || a.name.localeCompare(b.name);
  });
}

/** A tray set to PLA is offered a PLA+ spool, and one with no material recorded, after the exact ones: the printer
 *  has no PLA+ setting, and a spool nobody typed a material for may well be PLA. Only offered, never loaded by
 *  itself (agrees() and rankCandidates() stay exact). */
export function isLooser(tray: { type: string }, s: { material: string | null }): boolean {
  if (norm(tray.type) !== "pla") return false;
  return norm(s.material) === "pla+" || !norm(s.material);
}

/** The spools to put on a question card: same material only, the ones that
 *  agree with the colour first, one on another printer last, then open before
 *  sealed, then (on an AMS slot) the spool last in THAT slot, then the last ones loaded on this printer, then newest opened. A
 *  used-up spool is never offered. Colour never rules a spool out here: it is
 *  the printer's setting. */
export function rankForQuestion(tray: { type: string; color: string | null }, spools: readonly Candidate[], thisMachine: string, amsSlot: string | null = null): Candidate[] {
  const same = spools.filter((s) => s.state !== "empty" && s.gramsLeft !== 0 && (norm(s.material) === norm(tray.type) || isLooser(tray, s)));
  const key = (s: Candidate) => [isLooser(tray, s) ? 1 : 0, agrees(s, tray) ? 0 : 1, !s.onMachine || s.onMachine === thisMachine ? 0 : 1, s.state === "open" ? 0 : 1, amsSlot && s.lastSlot === amsSlot ? 0 : 1] as const;
  return [...same].sort((a, b) => {
    const ka = key(a), kb = key(b);
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    return (Date.parse(b.lastHere ?? "") || 0) - (Date.parse(a.lastHere ?? "") || 0) || (Date.parse(b.opened ?? "") || 0) - (Date.parse(a.opened ?? "") || 0) || a.name.localeCompare(b.name);
  });
}

export async function followTrays(readings: readonly TrayReading[], ports: FollowPorts, thisMachine: string): Promise<Move[]> {
  if (!readings.length) return [];
  const moves: Move[] = [];
  const before = await ports.previous();
  await ports.ensureSlots(Math.max(...readings.map((r) => Number(r.slot))));
  const loaded = await ports.loaded();
  const standing = (await ports.standing?.()) ?? new Map<string, { partId: string; material: string | null }>();
  for (const r of readings) {
    const was = before.get(r.slot);
    if (!was) { moves.push({ kind: "remembered", slot: r.slot }); continue; }
    // Only a CHANGE is news. "Is anything in it" turning from unknown (a printer's first report since an update or a
    // restart) to known is the record catching up, never a change: nothing moves, nothing asks.
    if ((was.type ?? null) === r.type && (was.color ?? null) === r.color && ((was.present ?? null) === null || (was.present ?? null) === (r.present ?? null))) continue;
    const here = loaded.find((l) => l.slot === r.slot);
    // In the tray, not yet defined on the printer: a spool is loaded and nothing says which. Not an empty slot.
    if (!r.type && r.present === true) {
      const said = standing.get(r.slot);
      if (said && answerHolds({ ...said, material: null }, here?.partId, "-")) continue;
      const all = await ports.candidates("", null);
      await ports.ask({ slot: r.slot, type: "", color: null, why: "tray", candidates: rankRecent(all, thisMachine), colorMatched: false, undefinedTray: true });
      moves.push({ kind: "asked", slot: r.slot, candidates: all.length });
      continue;
    }
    if (!r.type) {
      await ports.release?.(r.slot);
      await ports.closeQuestion?.(r.slot, "cleared");
      if (here) { await ports.unload(here.partId); moves.push({ kind: "unloaded", slot: r.slot, partId: here.partId }); }
      continue;
    }
    // A person said which spool this is: the printer's colour setting is not a sensor and never unloads it.
    // The answer binds until the slot reads empty or its material changes.
    // The external holder keeps the last setting with nothing on it: any CHANGE of its setting ends an answer, and a
    // reading there never loads a spool by itself, even with one exact match (it asks).
    const ext = r.source === "ext";
    const said = standing.get(r.slot);
    if (said) {
      if (!ext && answerHolds(said, here?.partId, r.type)) continue;
      await ports.release?.(r.slot);
    }
    if (here && agrees(here, r)) { await ports.closeQuestion?.(r.slot, "matched"); continue; }
    // What was in the slot is not what the tray says now. Colour, material and name are never an identity (two
    // spools can look the same), so nothing is taken off, loaded or purged on a guess: the person is asked, and the
    // spool they chose stays until they answer. (An identity the printer reads from the spool itself, matched to one
    // spool record, is the only thing that could move one; no spool record carries one yet.)
    const all = await ports.candidates(r.type, r.color);
    const found = rankCandidates({ type: r.type, color: r.color }, all, thisMachine);
    const offered = rankForQuestion({ type: r.type, color: r.color }, all, thisMachine, r.source.startsWith("ams") ? r.slot : null);
    await ports.ask({ slot: r.slot, type: r.type, color: r.color, why: "tray", candidates: offered, colorMatched: found.length > 0 });
    moves.push({ kind: "asked", slot: r.slot, candidates: offered.length });
  }
  await ports.remember([...readings]);
  await ports.settle?.();
  return moves;
}

// ── The tenant side ─────────────────────────────────────────────────────

/** The spools of the workspace, as candidates. Material and colour come from
 *  the spool, else its filament type (the instance-of link), as the print
 *  check reads them. */
export async function spoolCandidates(orgId: string): Promise<Candidate[]> {
  // A named instance is its own kind (`<instance>:item`); the base kind lists nothing of it.
  const page = await platform().entities.listAll(orgId, SPOOL_INSTANCE_KIND, {}, { role: "owner" } as never).catch(() => null);
  const spools = page?.items ?? [];
  if (!spools.length) return [];
  const links = await platform().pairings.findBySources({ orgId, sourceKind: THING_KIND, sourceIds: spools.map((s) => s.id), targetKind: THING_KIND, relationshipKind: "instance-of" }).catch(() => []);
  const typeOf = new Map(links.map((l) => [l.sourceId, l.targetId]));
  const typeIds = [...new Set(links.map((l) => l.targetId))];
  const types = typeIds.length ? await platform().entities.lookupMany(orgId, typeIds.map((id) => ({ kind: THING_KIND, id }))) : [];
  const typeFields = new Map(types.map((t) => [t.id, t.fields ?? {}]));
  const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  return spools.map((s) => {
    const type = typeFields.get(typeOf.get(s.id) ?? "") ?? {};
    const md = { ...type, ...rec(type.metadata), ...s.fields, ...rec(s.fields.metadata) } as Record<string, unknown>;
    const stock = rec(s.fields.stock);
    const left = typeof stock.remaining === "number" ? stock.remaining : null;
    const when = (md.opened_at ?? md.updated_at ?? md.created_at) as unknown;
    return {
      id: s.id,
      name: s.title,
      material: typeof md.material === "string" ? md.material : null,
      color: typeof md.color === "string" ? md.color : null,
      state: typeof md.state === "string" ? md.state : null,
      gramsLeft: stock.unit === "g" ? left : null,
      opened: typeof when === "string" || when instanceof Date ? new Date(when as string).toISOString() : null,
      onMachine: null,
      assetId: typeof s.fields.asset_id === "number" ? s.fields.asset_id : Number.isFinite(Number(s.fields.asset_id)) && s.fields.asset_id != null ? Number(s.fields.asset_id) : null,
      image: typeof s.fields.image_path === "string" && s.fields.image_path ? s.fields.image_path : null,
      upc: typeof md.upc === "string" && md.upc.trim() ? md.upc.trim() : null,
      fullG: Number(md.initial_g) > 0 ? Number(md.initial_g) : null,
    };
  });
}

/** Which of these are loaded on a printer (any), so a free spool is preferred. */
export async function placeOn(orgId: string, list: Candidate[]): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const names = new Map<string, string | null>();
  for (const c of list) {
    const home = await platform().placement.containerOf({ orgId, containee: { kind: THING_KIND, id: c.id } }).catch(() => null);
    let where: string | null = null;
    if (home) {
      const key = `${home.kind}:${home.id}`;
      if (!names.has(key)) names.set(key, (await platform().entities.lookup(orgId, home.kind, home.id).catch(() => null))?.title ?? null);
      where = names.get(key) ?? null;
    }
    out.push({ ...c, onMachine: home?.kind === MACHINE_KIND ? home.id : null, where });
  }
  return out;
}

const VIA = "followed the printer's own reading";

export function tenantPorts(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, machineId: string): FollowPorts {
  return {
    async previous() {
      const rows = await db.selectFrom("digifab_tray_readings").select(["slot", "tray_type", "tray_color", "present"]).where("connection_id", "=", connId).where("serial", "=", serial).execute();
      return new Map(rows.map((r) => [r.slot, { type: r.tray_type, color: r.tray_color, present: r.present }]));
    },
    async remember(readings) {
      for (const r of readings) {
        await db.insertInto("digifab_tray_readings").values({ connection_id: connId, serial, slot: r.slot, tray_type: r.type, tray_color: r.color, present: r.present ?? null })
          .onConflict((oc) => oc.columns(["connection_id", "serial", "slot"]).doUpdateSet({
            tray_type: r.type, tray_color: r.color, present: r.present ?? null,
            changed_at: sql<Date>`case when digifab_tray_readings.tray_type is not distinct from ${r.type} and digifab_tray_readings.tray_color is not distinct from ${r.color} and digifab_tray_readings.present is not distinct from ${r.present ?? null} then digifab_tray_readings.changed_at else now() end`,
          })).execute();
      }
    },
    async ensureSlots(n) {
      const row = await db.selectFrom("digifab_machine_slots").select("slots").where("machine_id", "=", machineId).executeTakeFirst();
      if ((row?.slots ?? 1) >= n) return;
      await db.insertInto("digifab_machine_slots").values({ machine_id: machineId, slots: n })
        .onConflict((oc) => oc.column("machine_id").doUpdateSet({ slots: n, updated_at: new Date() })).execute();
    },
    async loaded() {
      const read = await loadedSpoolsForMachine(orgId, machineId);
      return read.map((l) => ({ slot: l.slot ?? "", partId: l.spool.id, material: l.material, color: l.color })).filter((l) => l.slot);
    },
    async unload(partId) {
      await platform().placement.returnHome({ orgId, containee: { kind: THING_KIND, id: partId }, placedBy: null, via: VIA });
    },
    async load(partId, slot) {
      await platform().placement.place({ orgId, containee: { kind: THING_KIND, id: partId }, container: { kind: MACHINE_KIND, id: machineId }, slot, oneToASlot: true, placedBy: null, via: VIA });
    },
    async candidates() {
      return placeOn(orgId, await spoolCandidates(orgId));
    },
    ask: async (q) => {
      // A tray with something in it and no type asks at once (nothing is still changing); a changing colour waits to settle.
      if (q.undefinedTray) await askNow(db, orgId, machineId, q);
      else await askAbout(db, machineId, q.slot, { type: q.type, color: q.color });
    },
    standing: () => standingAnswers(db, machineId),
    release: (slot) => releaseAnswer(db, machineId, slot),
    closeQuestion: (slot, how) => closeOpen(db, machineId, slot, how),
    settle: async () => { await sendSettledQuestions(db, orgId, machineId); },
    purge: (partId, slot) => purgeOnLoad(db, orgId, machineId, partId, slot),
  };
}

/** The colour as a person says it ("white"), never as a code. */
const colourName = (value: string | null) => nameColour(value);

/** The page a person answers on: it already knows the printer and the slot. */
export const slotQuestionPath = (machineId: string, slot: string) => `/station/printer/${machineId}/slot/${slot}`;

/** What the card says, in honest words: the colour is the printer's setting, never its eyes. */
export function questionWords(p: { printer: string; slot: string; type: string; color: string | null; colorMatched: boolean; candidates: number; why: "tray" | "print" }): { message: string; heading: string; body: string } {
  const colour = colourName(p.color);
  const what = [colour, p.type].filter(Boolean).join(" ");
  if (!p.type) {
    const h = `Something was loaded in ${p.printer} slot ${p.slot}. What is it?`;
    const b = "The printer has not been told what it is. Open this and say which spool: scan its barcode, photograph its label, or pick it. Or set it on the printer and Cobblr finds it.";
    return { message: h, heading: h, body: b };
  }
  const heading = `Which spool is on ${p.printer} slot ${p.slot}?`;
  const lead = p.why === "print" ? `${p.printer} printed in ${what}, and slot ${p.slot} says otherwise.` : `${p.printer} slot ${p.slot} now says ${what}.`;
  const reading = p.candidates === 0
    ? `Cobblr has no ${p.type} spool to offer. You can add it from a scan or a photo of its label.`
    : p.colorMatched || !p.color
      ? "Open this and say which one it is: scan its barcode, photograph its label, or pick it."
      : `The printer is set to ${colour}, which matches none of your spools. The colour is a setting on the printer, not something it sees. Open this and say which one is on it: scan its barcode, photograph its label, or pick it.`;
  const body = `${lead} ${reading}`;
  return { message: `${heading} ${body}`, heading, body };
}

/** The spools a question is about, ranked, with when each was last on this printer. */
async function offeredFor(db: Kysely<DigifabDB>, orgId: string, machineId: string, reading: { type: string; color: string | null } | null, slot: string | null = null): Promise<{ offered: Candidate[]; colorMatched: boolean }> {
  const here = await lastLoadedHere(db, machineId);
  const slots = await lastLoadedSlots(db, machineId);
  const all = (await placeOn(orgId, await spoolCandidates(orgId))).map((c) => ({ ...c, lastHere: here.get(c.id) ?? null, lastSlot: slots.get(c.id) ?? null }));
  if (!reading) return { offered: rankRecent(all, machineId), colorMatched: false };
  const offered = rankForQuestion(reading, all, machineId, slot && (await isAmsSlot(db, machineId, slot)) ? slot : null);
  return { offered, colorMatched: rankCandidates(reading, all, machineId).length > 0 };
}

/** Tell the people who hear about this kind, ONCE per question: the card opens the page that
 *  asks. Its one button is "Not now"; answering anywhere closes every copy. */
async function sendCard(orgId: string, machineId: string, questionId: string, q: Question): Promise<void> {
  const machine = await platform().entities.lookup(orgId, MACHINE_KIND, machineId).catch(() => null);
  const words = questionWords({ printer: machine?.title || "A printer", slot: q.slot, type: q.type, color: q.color, colorMatched: q.colorMatched, candidates: q.candidates.length, why: q.why });
  const members = await platform().notifications.audienceFor(orgId, "digifab.filament.choose").catch(() => [] as string[]);
  await Promise.all(members.map((userId) => platform().notifications.dispatch({
    orgId, userId, eventType: "digifab.filament.choose", message: words.message, card: { heading: words.heading, body: words.body },
    module: MACHINE_KIND.split(":")[0]!, entityType: MACHINE_KIND.split(":")[1]!, entityId: machineId,
    idempotencyKey: `slot-question:${questionId}:${userId}`,
    link_url: slotQuestionPath(machineId, q.slot),
    actions: [{ id: "not-now", label: "Not now", action: SKIP_ACTION, args: { question_id: questionId, machine_id: machineId, slot: q.slot }, style: "secondary" as const }],
  }).catch(() => {})));
}

export const SKIP_ACTION = "digifab:leave-slot-question";

/** The cards of every question whose reading has stood still. */
export async function sendSettledQuestions(db: Kysely<DigifabDB>, orgId: string, machineId: string): Promise<number> {
  const due: OpenQuestion[] = await claimSettled(db, machineId);
  for (const d of due) {
    const { offered, colorMatched } = await offeredFor(db, orgId, machineId, d.type ? { type: d.type, color: d.color } : null, d.slot);
    await sendCard(orgId, machineId, d.id, { slot: d.slot, type: d.type ?? "", color: d.color, why: "tray", candidates: offered, colorMatched, undefinedTray: !d.type });
  }
  return due.length;
}

/** A print whose file named another filament: asked at once (the print is the
 *  reason, not a tray that might still be changing), still one question per slot. */
export async function askNow(db: Kysely<DigifabDB>, orgId: string, machineId: string, q: Question): Promise<void> {
  const open = await askAbout(db, machineId, q.slot, { type: q.type || null, color: q.color });
  const claimed = await db.updateTable("digifab_slot_questions").set({ asked_at: new Date() }).where("id", "=", open.id).where("asked_at", "is", null).returning("id").executeTakeFirst();
  if (claimed) await sendCard(orgId, machineId, open.id, q);
}

/** Follow one printer's report. A printer with no machine link is not followed. */
export async function followPrinterFilament(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, report: unknown): Promise<Move[]> {
  const readings = readTrays(report);
  if (!readings.length) return [];
  const link = await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", connId).where("remote_device_id", "=", serial).executeTakeFirst();
  if (!link?.machine_id) return [];
  return followTrays(readings, tenantPorts(db, orgId, connId, serial, link.machine_id), link.machine_id);
}

export { loadedOn };
