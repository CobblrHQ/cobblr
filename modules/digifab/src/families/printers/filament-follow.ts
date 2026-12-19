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
import { sql, type Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { readTrays, nearColor, type TrayReading } from "./bambu/tray-reading.js";
import { loadedOn, MACHINE_KIND } from "./loaded-spools.js";
import { purgeOnLoad } from "./purge-prime.js";
import { loadedSpoolsForMachine } from "./api/printing-profiles.js";

const THING_KIND = "inventory:part";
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
}

export interface Question {
  slot: string;
  type: string;
  color: string | null;
  /** Why it is asked: a tray that changed, or a print whose file named another filament. */
  why: "tray" | "print";
  candidates: Candidate[];
}

export interface FollowPorts {
  previous(): Promise<Map<string, { type: string | null; color: string | null }>>;
  remember(readings: TrayReading[]): Promise<void>;
  /** The printer has at least this many slots (an AMS makes it four or five). */
  ensureSlots(n: number): Promise<void>;
  loaded(): Promise<Array<{ slot: string; partId: string; material: string | null; color: string | null }>>;
  unload(partId: string): Promise<void>;
  load(partId: string, slot: string): Promise<void>;
  candidates(type: string, color: string | null): Promise<Candidate[]>;
  ask(q: Question): Promise<void>;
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

export async function followTrays(readings: readonly TrayReading[], ports: FollowPorts, thisMachine: string): Promise<Move[]> {
  if (!readings.length) return [];
  const moves: Move[] = [];
  const before = await ports.previous();
  await ports.ensureSlots(Math.max(...readings.map((r) => Number(r.slot))));
  const loaded = await ports.loaded();
  for (const r of readings) {
    const was = before.get(r.slot);
    if (!was) { moves.push({ kind: "remembered", slot: r.slot }); continue; }
    if ((was.type ?? null) === r.type && (was.color ?? null) === r.color) continue;
    const here = loaded.find((l) => l.slot === r.slot);
    if (!r.type) {
      if (here) { await ports.unload(here.partId); moves.push({ kind: "unloaded", slot: r.slot, partId: here.partId }); }
      continue;
    }
    if (here && agrees(here, r)) continue;
    // What was in the slot is not what the tray says now: it is off the printer.
    if (here) { await ports.unload(here.partId); moves.push({ kind: "unloaded", slot: r.slot, partId: here.partId }); }
    const found = rankCandidates({ type: r.type, color: r.color }, await ports.candidates(r.type, r.color), thisMachine);
    const exact = found.length === 1 ? found[0]! : null;
    if (exact) { await ports.load(exact.id, r.slot); await ports.purge?.(exact.id, r.slot); moves.push({ kind: "loaded", slot: r.slot, partId: exact.id }); continue; }
    await ports.ask({ slot: r.slot, type: r.type, color: r.color, why: "tray", candidates: found });
    moves.push({ kind: "asked", slot: r.slot, candidates: found.length });
  }
  await ports.remember([...readings]);
  return moves;
}

// ── The tenant side ─────────────────────────────────────────────────────

/** The spools of the workspace, as candidates. Material and colour come from
 *  the spool, else its filament type (the instance-of link), as the print
 *  check reads them. */
export async function spoolCandidates(orgId: string): Promise<Candidate[]> {
  const page = await platform().entities.listAll(orgId, THING_KIND, { filter: { instance: "filament" } }, { role: "owner" } as never).catch(() => null);
  const spools = (page?.items ?? []).filter((e) => !e.instance || e.instance === "filament");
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
    };
  });
}

/** Which of these are loaded on a printer (any), so a free spool is preferred. */
async function placeOn(orgId: string, list: Candidate[]): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const c of list) {
    const home = await platform().placement.containerOf({ orgId, containee: { kind: THING_KIND, id: c.id } }).catch(() => null);
    out.push({ ...c, onMachine: home?.kind === MACHINE_KIND ? home.id : null });
  }
  return out;
}

const VIA = "followed the printer's own reading";

export function tenantPorts(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, machineId: string): FollowPorts {
  return {
    async previous() {
      const rows = await db.selectFrom("digifab_tray_readings").select(["slot", "tray_type", "tray_color"]).where("connection_id", "=", connId).where("serial", "=", serial).execute();
      return new Map(rows.map((r) => [r.slot, { type: r.tray_type, color: r.tray_color }]));
    },
    async remember(readings) {
      for (const r of readings) {
        await db.insertInto("digifab_tray_readings").values({ connection_id: connId, serial, slot: r.slot, tray_type: r.type, tray_color: r.color })
          .onConflict((oc) => oc.columns(["connection_id", "serial", "slot"]).doUpdateSet({
            tray_type: r.type, tray_color: r.color,
            changed_at: sql<Date>`case when digifab_tray_readings.tray_type is not distinct from ${r.type} and digifab_tray_readings.tray_color is not distinct from ${r.color} then digifab_tray_readings.changed_at else now() end`,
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
    ask: (q) => askOwner(orgId, machineId, q),
    purge: (partId, slot) => purgeOnLoad(db, orgId, machineId, partId, slot),
  };
}

const colorWords = (hex: string | null) => (hex ? ` ${hex}` : "");

/** Tell the people who hear about this kind. One tap loads a candidate. */
export async function askOwner(orgId: string, machineId: string, q: Question): Promise<void> {
  const machine = await platform().entities.lookup(orgId, MACHINE_KIND, machineId).catch(() => null);
  const printer = machine?.title || "A printer";
  const what = `${q.type}${colorWords(q.color)}`;
  const link = await platform().entities.recordAddressForEntity(orgId, MACHINE_KIND, machineId).catch(() => undefined);
  const lead = q.why === "print" ? `${printer} printed in ${what}, and slot ${q.slot} says otherwise.` : `${printer} slot ${q.slot} now holds ${what}.`;
  const shown = q.candidates.slice(0, 4);
  const message = !q.candidates.length
    ? `${lead} Cobblr has no spool like that. Add one in Filament, then load it on the printer.`
    : `${lead} Which spool is it?`;
  const members = await platform().notifications.audienceFor(orgId, "digifab.filament.choose").catch(() => [] as string[]);
  const key = `loaded-ask:${machineId}:${q.slot}:${what}:${q.candidates.map((c) => c.id).join(",")}`;
  await Promise.all(members.map((userId) => platform().notifications.dispatch({
    orgId, userId, eventType: "digifab.filament.choose", message, module: MACHINE_KIND.split(":")[0]!, entityType: MACHINE_KIND.split(":")[1]!, entityId: machineId,
    idempotencyKey: `${key}:${userId}`,
    ...(link ? { link_url: link } : { no_link_reason: "the printer has no page" }),
    ...(shown.length ? {
      actions: shown.map((c, i) => ({
        id: `load-${i}`,
        label: `${c.name}${c.gramsLeft != null ? ` (${Math.round(c.gramsLeft)} g)` : ""}`,
        short: c.name,
        action: "digifab:load-on-printer",
        args: { machine_id: machineId, part_id: c.id, slot: q.slot },
        style: i === 0 ? ("primary" as const) : ("secondary" as const),
      })),
    } : {}),
  }).catch(() => {})));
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
