import { sendDeviceNotice } from "../../device-notice.js";
import { noticeTiming } from "../../notice-timing.js";
// The printer keeps its own Loaded filament (#9953).
//
// A printer's report says what is in each tray. When a tray CHANGES, the
// spool Cobblr has placed on the printer follows it: an empty tray sends its
// spool home; a changed setting opens a question with recent candidates. A
// colour or material setting never identifies a physical spool by itself. The first reading of a slot is only
// remembered, so switching this on never moves anything by itself. A reading
// that differs waits in tray-settle.ts until it has stood still; what gets
// here is a change that lasted.
//
// followTrays is the rule, over ports (what was read last, what is loaded, how
// to move a spool, how to ask); followPrinterFilament binds it to the tenant.

import { platform } from "@cobblr/platform-contract";
import { nameColour } from "@cobblr/platform-contract/colour";
import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { readTrays, nearColor, type TrayReading } from "./bambu/tray-reading.js";
import { loadedOn, MACHINE_KIND } from "./loaded-spools.js";
import { answerHolds, askAbout, claimUnsent, closeOpen, isAmsSlot, lastLoadedHere, lastLoadedSlots, openFor, releaseAnswer, standingAnswers, QUESTION_CLAIM_MS, type OpenQuestion } from "./slot-questions.js";
import { noteReadings, sameReading, settledReadings, type Settled } from "./tray-settle.js";
import { noteTrays } from "./tray-story.js";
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
  ask(q: Question): Promise<void | Pick<OpenQuestion, "askedAt" | "chainId" | "cardId">>;
  /** The answers a person gave that still stand, by slot. */
  standing?(): Promise<Map<string, { partId: string; material: string | null }>>;
  /** Why a changed setting keeps the recorded spool instead of asking again. */
  kept?(slot: string, why: "answer" | "match"): void;
  /** The slot read empty or changed material: its answer binds no more. */
  release?(slot: string): Promise<void>;
  /** The slot's question is moot: it read empty, or one spool fits. */
  closeQuestion?(slot: string, how: "cleared" | "matched"): Promise<void>;
  /** A spool just loaded: the printer purges some of it (purge-prime.ts). */
  purge?(partId: string, slot: string): Promise<void>;
}

export type Move =
  | { kind: "remembered"; slot: string }
  | { kind: "unloaded"; slot: string; partId: string }
  | { kind: "loaded"; slot: string; partId: string }
  | { kind: "asked"; slot: string; candidates: number; alreadyAsked?: boolean; cardChain?: string };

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
    if (sameReading(was, r)) continue;
    const here = loaded.find((l) => l.slot === r.slot);
    // In the tray, not yet defined on the printer: a spool is loaded and nothing says which. Not an empty slot.
    if (!r.type && r.present === true) {
      const said = standing.get(r.slot);
      if (said && answerHolds({ ...said, material: null }, here?.partId, "-")) { ports.kept?.(r.slot, "answer"); continue; }
      const all = await ports.candidates("", null);
      const question = await ports.ask({ slot: r.slot, type: "", color: null, why: "tray", candidates: rankRecent(all, thisMachine), colorMatched: false, undefinedTray: true });
      moves.push({ kind: "asked", slot: r.slot, candidates: all.length, ...(question && question.askedAt ? { alreadyAsked: true } : {}), ...(question && question.chainId ? { cardChain: question.chainId } : {}) });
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
      if (!ext && answerHolds(said, here?.partId, r.type)) { ports.kept?.(r.slot, "answer"); continue; }
      await ports.release?.(r.slot);
    }
    if (here && agrees(here, r)) { await ports.closeQuestion?.(r.slot, "matched"); ports.kept?.(r.slot, "match"); continue; }
    // What was in the slot is not what the tray says now. Colour, material and name are never an identity (two
    // spools can look the same), so nothing is taken off, loaded or purged on a guess: the person is asked, and the
    // spool they chose stays until they answer. (An identity the printer reads from the spool itself, matched to one
    // spool record, is the only thing that could move one; no spool record carries one yet.)
    const all = await ports.candidates(r.type, r.color);
    const found = rankCandidates({ type: r.type, color: r.color }, all, thisMachine);
    const offered = rankForQuestion({ type: r.type, color: r.color }, all, thisMachine, r.source.startsWith("ams") ? r.slot : null);
    const question = await ports.ask({ slot: r.slot, type: r.type, color: r.color, why: "tray", candidates: offered, colorMatched: found.length > 0 });
    moves.push({ kind: "asked", slot: r.slot, candidates: offered.length, ...(question && question.askedAt ? { alreadyAsked: true } : {}), ...(question && question.chainId ? { cardChain: question.chainId } : {}) });
  }
  await ports.remember([...readings]);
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

export function tenantPorts(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, machineId: string, quiet: ReadonlySet<string> = new Set(), chainId?: string): FollowPorts {
  return {
    async previous() {
      const rows = await db.selectFrom("digifab_tray_readings").select(["slot", "tray_type", "tray_color", "present"]).where("connection_id", "=", connId).where("serial", "=", serial).execute();
      return new Map(rows.map((r) => [r.slot, { type: r.tray_type, color: r.tray_color, present: r.present }]));
    },
    async remember(readings) {
      for (const r of readings) {
        await db.insertInto("digifab_tray_readings").values({ connection_id: connId, serial, slot: r.slot, source: r.source, tray_type: r.type, tray_color: r.color, present: r.present ?? null })
          .onConflict((oc) => oc.columns(["connection_id", "serial", "slot"]).doUpdateSet({
            source: r.source, tray_type: r.type, tray_color: r.color, present: r.present ?? null,
            pending_type: null, pending_color: null, pending_present: null, pending_since: null, pending_chain_id: null, pending_live: null,
            held_type: r.type ? null : sql<string | null>`coalesce(digifab_tray_readings.tray_type, digifab_tray_readings.held_type)`,
            held_color: r.type ? null : sql<string | null>`case when digifab_tray_readings.tray_type is not null then digifab_tray_readings.tray_color else digifab_tray_readings.held_color end`,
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
    ask: (q) => askAbout(db, machineId, q.slot, { type: q.type || null, color: q.color }, quiet.has(q.slot), chainId),
    standing: () => standingAnswers(db, machineId),
    release: (slot) => releaseAnswer(db, machineId, slot),
    closeQuestion: (slot, how) => closeOpen(db, machineId, slot, how),
    purge: (partId, slot) => purgeOnLoad(db, orgId, machineId, partId, slot),
  };
}

/** The page a person answers on: it already knows the printer and the slot. */
export const slotQuestionPath = (machineId: string, slot: string) => `/station/printer/${machineId}/slot/${slot}`;

/** What the card says, in honest words: the colour is the printer's setting, never its eyes. */
export function questionWords(p: { printer: string; slot: string; type: string; color: string | null; colorMatched: boolean; candidates: number; why: "tray" | "print" }): { message: string; heading: string; body: string } {
  const colourWords = nameColour(p.color);
  const what = [colourWords, p.type].filter(Boolean).join(" ");
  if (!p.type) {
    const h = `What is in ${p.printer} slot ${p.slot}?`;
    const b = "Something is in it, and the printer has not been told what. Open this and say which spool: scan its barcode, photograph its label, or pick it. Or set it on the printer and Cobblr finds it.";
    return { message: h, heading: h, body: b };
  }
  const heading = `Which spool is on ${p.printer} slot ${p.slot}?`;
  const lead = p.why === "print" ? `${p.printer} printed in ${what}, and slot ${p.slot} says otherwise.` : `${p.printer} slot ${p.slot} now says ${what}.`;
  const reading = p.candidates === 0
    ? `Cobblr has no ${p.type} spool to offer. You can add it from a scan or a photo of its label.`
    : p.colorMatched || !p.color
      ? "Open this and say which one it is: scan its barcode, photograph its label, or pick it."
      : `The printer is set to ${colourWords}, which matches none of your spools. The colour is a setting on the printer, not something it sees. Open this and say which one is on it: scan its barcode, photograph its label, or pick it.`;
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

/** Tell the people who hear about this kind, once per question: one card for however many slots wait. It opens the
 *  page that asks, which goes on to the next slot. Its one button is "Not now"; answering anywhere closes every copy. */
async function sendCard(orgId: string, asked: Array<{ questionId: string; machineId: string; q: Question }>, cardId: string): Promise<{ recorded: number; unconfirmed: number }> {
  const first = asked[0];
  if (!first) return { recorded: 0, unconfirmed: 0 };
  const names = new Map<string, string>();
  for (const { machineId } of asked) if (!names.has(machineId)) names.set(machineId, (await platform().entities.lookup(orgId, MACHINE_KIND, machineId).catch(() => null))?.title || "A printer");
  const { machineId, q } = first;
  const words = asked.length === 1
    ? questionWords({ printer: names.get(machineId)!, slot: q.slot, type: q.type, color: q.color, colorMatched: q.colorMatched, candidates: q.candidates.length, why: q.why })
    : manyWords(asked.map((a) => ({ printer: names.get(a.machineId)!, slot: a.q.slot, type: a.q.type, color: a.q.color })));
  let members: string[];
  try { members = await platform().notifications.audienceFor(orgId, "digifab.filament.choose"); }
  catch (error) {
    platform().health.notePassFailure("digifab.slot-question-delivery", orgId, error);
    return { recorded: 0, unconfirmed: 1 };
  }
  const more = asked.slice(1).map((a) => a.questionId).join(",");
  const results = await Promise.all(members.map((userId) => sendDeviceNotice({ timing: noticeTiming(true, null, new Date()), urgency: "ordinary",
    orgId, userId, eventType: "digifab.filament.choose", message: words.message, card: filamentQuestionCard(words, asked.map((a) => a.q.color)),
    module: MACHINE_KIND.split(":")[0]!, entityType: MACHINE_KIND.split(":")[1]!, entityId: machineId,
    idempotencyKey: `slot-question:${cardId}:${userId}`,
    link_url: slotQuestionPath(machineId, q.slot),
    actions: [{ id: "not-now", label: "Not now", action: SKIP_ACTION, args: { question_id: first.questionId, machine_id: machineId, slot: q.slot, ...(more ? { more } : {}) }, style: "secondary" as const }],
  }).then((result) => ({ recorded: result.notificationId ? 1 : 0, unconfirmed: 0 })).catch((error: unknown) => {
    platform().health.notePassFailure("digifab.slot-question-delivery", `${orgId}:${userId}`, error);
    return { recorded: 0, unconfirmed: 1 };
  })));
  return results.reduce((sum, result) => ({ recorded: sum.recorded + result.recorded, unconfirmed: sum.unconfirmed + result.unconfirmed }), { recorded: 0, unconfirmed: 0 });
}

export function filamentQuestionCard(words: { heading: string; body: string }, colours: readonly (string | null)[]): { heading: string; body: string; color?: string } {
  return { heading: words.heading, body: words.body, ...(colours.length === 1 && colours[0] ? { color: colours[0] } : {}) };
}

/** Several slots in one message. */
export function manyWords(slots: ReadonlyArray<{ printer: string; slot: string; type: string; color: string | null }>): { message: string; heading: string; body: string } {
  const heading = "Which spools are on these slots?";
  const lines = slots.slice(0, 12).map((s) => `${s.printer} slot ${s.slot}: ${[nameColour(s.color), s.type].filter(Boolean).join(" ") || "not set on the printer"}`);
  const rest = slots.length > 12 ? `, and ${slots.length - 12} more` : "";
  const body = `${lines.join("\n")}${rest}\n\nOpen this and answer them one after another.`;
  return { message: `${heading} ${lines.join(", ")}${rest}.`, heading, body };
}

export const SKIP_ACTION = "digifab:leave-slot-question";

/** Send what the workspace's slots are waiting to ask, as one card. True while more is still gathering. */
export async function sendWaitingQuestions(db: Kysely<DigifabDB>, orgId: string, now: Date = new Date()): Promise<{ sent: number; waits: boolean }> {
  const { questions, waits } = await claimUnsent(db, now);
  const groups = new Map<string, OpenQuestion[]>();
  for (const question of questions) {
    const key = question.cardId ?? "new";
    groups.set(key, [...(groups.get(key) ?? []), question]);
  }
  let sent = 0, unconfirmed = false;
  for (const group of groups.values()) {
    const asked: Array<{ questionId: string; machineId: string; q: Question }> = [];
    for (const d of group) {
      const { offered, colorMatched } = await offeredFor(db, orgId, d.machineId, d.type ? { type: d.type, color: d.color } : null, d.slot);
      asked.push({ questionId: d.id, machineId: d.machineId, q: { slot: d.slot, type: d.type ?? "", color: d.color, why: "tray", candidates: offered, colorMatched, undefinedTray: !d.type } });
    }
    const first = group[0]!;
    const cardId = first.cardId ?? first.id;
    const chainId = first.chainId ?? first.id;
    await db.updateTable("digifab_slot_questions").set({ card_id: cardId, chain_id: chainId }).where("id", "in", group.map((q) => q.id)).execute();
    await platform().activity.chain(() => platform().activity.decision("Settled slot questions waited for one card and now reach the saved audience and delivery policy.", async () => {
      const delivery = await sendCard(orgId, asked, cardId);
      const retry = delivery.unconfirmed > 0;
      unconfirmed ||= retry;
      if (!retry) sent += group.length;
      await db.updateTable("digifab_slot_questions").set({ asking_at: null, asked_at: retry ? null : now }).where("id", "in", group.map((q) => q.id)).execute();
      const [module, entityType] = MACHINE_KIND.split(":") as [string, string];
      for (const question of group) await platform().activity.explain({
        orgId, ref: { module, entityType, entityId: question.machineId },
        said: `Slot ${question.slot}'s question joined one card with ${group.length} slot question(s).`,
        because: { rule: "Questions that come together wait for one card, rather than one message per slot.", fromChain: question.chainId ?? undefined,
          ledTo: [delivery.recorded ? `Recorded the gathered card for ${delivery.recorded} people; each message keeps its channel outcome.${retry ? " Some results could not be confirmed; the same card will be retried." : ""}` : retry ? "The message result could not be confirmed. The same card will be retried without duplicating an existing message." : "No message was recorded: no chosen recipient accepted the card."], leftAlone: delivery.recorded === 0 && !retry, subject: `slot-card:${question.id}` },
      });
    }, orgId), chainId);
  }
  return { sent, waits: waits || unconfirmed };
}

/** A print whose file named another filament: asked at once (the print is the
 *  reason, not a tray that might still be changing), still one question per slot. */
export async function askNow(db: Kysely<DigifabDB>, orgId: string, machineId: string, q: Question): Promise<void> {
  const origin = platform().activity.context().chainId;
  const previous = await openFor(db, machineId, q.slot);
  const chainId = previous?.chainId ?? origin ?? undefined;
  const open = await askAbout(db, machineId, q.slot, { type: q.type || null, color: q.color }, false, chainId);
  const now = new Date();
  const claimed = await db.updateTable("digifab_slot_questions").set({ asking_at: now }).where("id", "=", open.id).where("asked_at", "is", null)
    .where(({ or, eb }) => or([eb("asking_at", "is", null), eb("asking_at", "<", new Date(now.getTime() - QUESTION_CLAIM_MS))])).returning("id").executeTakeFirst();
  if (!claimed) {
    const [module, entityType] = MACHINE_KIND.split(":") as [string, string];
    await platform().activity.chain(() => platform().activity.explain({
      orgId, ref: { module, entityType, entityId: machineId }, said: `A print needed the answer for slot ${q.slot} now.`,
      because: { rule: "One open slot question keeps its existing card or active delivery attempt instead of asking twice.",
        fromChain: origin && origin !== chainId ? origin : undefined, subject: `slot-card:${open.id}`,
        ledTo: [open.askedAt ? "Kept the question that was already sent; its answer page follows the current setting." : "Another delivery attempt still holds this question. A later pass can retry an expired claim."], leftAlone: true },
    }), chainId ?? open.id);
    return;
  }
  await platform().activity.chain(async () => {
    const cardId = open.cardId ?? open.id;
    await db.updateTable("digifab_slot_questions").set({ card_id: cardId, chain_id: chainId ?? open.id }).where("id", "=", open.id).execute();
    const result = await sendCard(orgId, [{ questionId: open.id, machineId, q }], cardId);
    await db.updateTable("digifab_slot_questions").set({ asking_at: null, asked_at: result.unconfirmed ? null : now }).where("id", "=", open.id).execute();
    const [module, entityType] = MACHINE_KIND.split(":") as [string, string];
    await platform().activity.explain({
      orgId, ref: { module, entityType, entityId: machineId }, said: `A print needed the answer for slot ${q.slot} now.`,
      because: { rule: "A print that used an unnamed or different filament makes the slot question worth asking immediately.",
        fromChain: origin && origin !== chainId ? origin : undefined, subject: `slot-card:${open.id}`,
        ledTo: [result.unconfirmed ? "The message result could not be confirmed. The same card will be retried." : result.recorded ? "Recorded the slot question; the message keeps its channel outcome." : "No message was recorded: no chosen recipient accepted the question."], leftAlone: !result.recorded && !result.unconfirmed },
    });
  }, chainId ?? open.id);
}

async function machineOf(db: Kysely<DigifabDB>, connId: string, serial: string): Promise<string | null> {
  return (await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", connId).where("remote_device_id", "=", serial).executeTakeFirst())?.machine_id ?? null;
}

/** Take down one printer's report. `live`: this server was already listening when it came, so a difference
 *  happened just now. True when a change waits to settle. A printer with no machine link is not followed. */
export async function followPrinterFilament(db: Kysely<DigifabDB>, connId: string, serial: string, report: unknown, live: boolean, now: Date = new Date()): Promise<boolean> {
  const readings = readTrays(report);
  if (!readings.length || !(await machineOf(db, connId, serial))) return false;
  return noteReadings(db, connId, serial, readings, live, now);
}

/** Act on one printer's changes that have stood still. True while others still wait. */
export async function followSettled(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, now: Date = new Date()): Promise<boolean> {
  const { settled, waits } = await settledReadings(db, connId, serial, now);
  const machineId = settled.length ? await machineOf(db, connId, serial) : null;
  if (machineId) {
    const quiet = new Set(settled.filter((s: Settled) => s.quiet).map((s) => s.slot));
    const shared = tenantPorts(db, orgId, connId, serial, machineId, quiet);
    const before = await shared.previous();
    const loaded = await shared.loaded();
    const standing = await shared.standing!();
    await shared.ensureSlots(Math.max(...settled.map((reading) => Number(reading.slot))));
    let candidates: ReturnType<FollowPorts["candidates"]> | undefined;
    for (const reading of settled) {
      await platform().activity.chain(() => platform().activity.decision("A changed slot reading stood still. Empty or changed trays release the old spool, while settings alone only open a question.", async () => {
        let kept: "answer" | "match" | undefined;
        const own = tenantPorts(db, orgId, connId, serial, machineId, quiet, reading.chainId);
        const ports: FollowPorts = {
          ...own,
          // A spool that came out is offered to the next slot as free: the list is read again after it.
          unload: async (partId) => { await own.unload(partId); candidates = undefined; },
          previous: async () => before, loaded: async () => loaded, standing: async () => standing,
          ensureSlots: async () => {}, candidates: (type, color) => candidates ??= shared.candidates(type, color),
          kept: (_slot, why) => { kept = why; } };
        const moves = await followTrays([reading], ports, machineId);
        await noteTrays({ orgId, machineId, reading, moves, kept });
      }, orgId), reading.chainId);
    }
  }
  return waits;
}

export { loadedOn };

/** Which workspaces have a question waiting is kept in memory; after a restart this is what still asks it. */
export function registerSlotQuestionDelivery(): void {
  // SAYS-WHY: sendWaitingQuestions above records each question it sends and the policy behind it (activity.explain); a pass with nothing waiting writes nothing.
  platform().sweeps.register(narrowSweep({
    name: "digifab.slot-question-delivery",
    module: "digifab",
    everyMs: 60_000,
    firstAfterMs: 30_000,
    visit: async ({ orgId, db }) => { await sendWaitingQuestions(db as Kysely<DigifabDB>, orgId); },
  }, async ({ db }) => !!await (db as Kysely<DigifabDB>).selectFrom("digifab_slot_questions").select("id")
    .where("closed_at", "is", null).where("asked_at", "is", null).where("quiet", "=", false).limit(1).executeTakeFirst()));
}
