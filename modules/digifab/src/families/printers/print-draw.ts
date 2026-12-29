// Every print that ends on a linked printer draws from the spools loaded on it,
// whoever started it (#9953): the app, the printer's screen, print-from-card, a
// Cobblr job. Until now only a job Cobblr completed drew anything.
//
// A print is known by its key (the printer's task and subtask ids, else its
// start time). The end of a print CLAIMS its key in digifab_print_draws
// (insert, do nothing on conflict), so the draw happens once however many
// reports, restarts or processes see it end; the claim is settled afterwards
// and retried by a sweep until the grams are known.
//
// Grams come from the file's own slice summary (the library's copy of its
// slice_info, per filament), else the cloud history's entry for the task. A
// print that stopped draws its share, layer_num / total_layer_num. A completed
// print that a Cobblr job ran is the job's own draw (loaded-spools.ts) and is
// never taken twice; one that stopped is drawn here, since the job's plan only
// exists for a completed print.

import { narrowSweep } from "@cobblr/platform-contract/sweep-candidates";
import { purgeSettings, takeOffSpool } from "./purge-prime.js";
import { normaliseActionResult } from "@cobblr/platform-contract/action-result";
import { platform } from "@cobblr/platform-contract";
import { stockWrite } from "@cobblr/platform-contract/stock-write";
import type { Kysely } from "kysely";
import type { DigifabDB } from "../../db.js";
import { loadedSpoolsForMachine } from "./api/printing-profiles.js";
import { agrees, askNow, sendWaitingQuestions, spoolCandidates, rankCandidates, rankForQuestion } from "./filament-follow.js";
import { wakeQuestion } from "./slot-questions.js";

const THING_KIND = "inventory:part";
export const PRINT_SOURCE = "digifab:print";
/** How long a print waits for its grams before it is called unknown. */
const PENDING_MS = 30 * 60_000;

const valid = (v: unknown): string | null => (typeof v === "string" || typeof v === "number") && String(v).trim() && String(v).trim() !== "0" ? String(v).trim() : null;

/** The print's key from a Bambu report: task and subtask ids, else its start time. */
export function printKeyOf(report: unknown): string | null {
  const p = (report ?? {}) as Record<string, unknown>;
  const ids = [valid(p.task_id), valid(p.subtask_id)].filter((v): v is string => !!v);
  if (ids.length) return ids.join("/");
  const start = Number(p.gcode_start_time);
  return Number.isFinite(start) && start > 0 ? `start:${Math.floor(start)}` : null;
}

/** The cloud history's id for a print: the task id, the first part of its key. */
export function cloudTaskIdOf(key: string): string | null {
  const first = key.split("/")[0]!;
  return /^\d+$/.test(first) ? first : null;
}

/** What share of the file a print used: all of it when it finished, else the
 *  layers done over the layers there are; none when the layers are not known. */
export function shareOf(outcome: "completed" | "failed", layer: number | null | undefined, total: number | null | undefined): number {
  if (outcome === "completed") return 1;
  if (!layer || !total || layer <= 0 || total <= 0) return 0;
  return Math.min(1, layer / total);
}

/** One filament a file uses: where it feeds from when the source says (a cloud
 *  task names the tray), its tool number when it does not, and its grams. */
export interface FilamentUse { slot: string | null; tool: number | null; type: string | null; color: string | null; grams: number }

const nums = (v: unknown): number[] => (Array.isArray(v) ? v.map((g) => (typeof g === "number" && Number.isFinite(g) ? g : 0)) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map((g) => (typeof g === "string" ? g : "")) : []);

/** The library's slice summary of a file (extract-metadata.ts), per filament. */
export function usesFromSlice(metadata: unknown): FilamentUse[] {
  const m = (metadata ?? {}) as Record<string, unknown>;
  const grams = nums(m.filament_g_by_tool);
  const types = strs(m.material_by_tool);
  const colors = strs(m.color_by_tool);
  const out: FilamentUse[] = [];
  grams.forEach((g, i) => { if (g > 0) out.push({ slot: null, tool: i + 1, type: types[i]?.trim().toUpperCase() || null, color: colors[i]?.trim() || null, grams: g }); });
  if (!out.length && typeof m.filament_g === "number" && m.filament_g > 0) out.push({ slot: null, tool: 1, type: typeof m.material === "string" ? m.material.toUpperCase() : null, color: null, grams: m.filament_g });
  return out;
}

/** A cloud history entry's weights: per tray when it names them (`amsDetailMapping`), else its total. */
export function usesFromCloudTask(raw: unknown, externalSlot: string): FilamentUse[] {
  const t = (raw ?? {}) as Record<string, unknown>;
  const map = Array.isArray(t.amsDetailMapping) ? (t.amsDetailMapping as Array<Record<string, unknown>>) : [];
  const out: FilamentUse[] = [];
  for (const m of map) {
    const grams = Number(m.weight);
    if (!(grams > 0)) continue;
    const ams = Number(m.ams);
    out.push({
      slot: Number.isInteger(ams) ? (ams === 254 ? externalSlot : String(ams + 1)) : null,
      tool: Number.isInteger(Number(m.filamentId)) && Number(m.filamentId) > 0 ? Number(m.filamentId) : null,
      type: typeof m.filamentType === "string" && m.filamentType.trim() ? m.filamentType.trim().toUpperCase() : null,
      color: typeof m.sourceColor === "string" && m.sourceColor.trim() ? `#${m.sourceColor.trim().replace(/^#/, "").slice(0, 6)}` : null,
      grams,
    });
  }
  if (out.length) return out;
  const total = Number(t.weight);
  return total > 0 ? [{ slot: null, tool: 1, type: null, color: null, grams: total }] : [];
}

export interface LoadedRef { slot: string; partId: string; material: string | null; color: string | null }
export interface PrintDraw { part_id: string; grams: number; slot: string; kind: "print" | "prime" }
export interface Mismatch { slot: string; type: string; color: string | null }

/** Which loaded spool pays for which filament, and what the file says that the
 *  slot does not. Pure. A filament goes to the slot its source names, else the
 *  one loaded spool that agrees with its type and colour, else the slot of its
 *  tool number; a lone spool pays a lone filament whatever its slot. Grams for
 *  a slot with nothing loaded are reported, never moved onto another spool. */
export function allocate(loaded: readonly LoadedRef[], uses: readonly FilamentUse[], share: number): { draws: PrintDraw[]; unfed: Array<{ slot: string; grams: number }>; mismatches: Mismatch[] } {
  const draws: PrintDraw[] = [];
  const unfed: Array<{ slot: string; grams: number }> = [];
  const mismatches: Mismatch[] = [];
  const round = (g: number) => Math.round(g * share * 100) / 100;
  for (const u of uses) {
    const grams = round(u.grams);
    if (!(grams > 0)) continue;
    const alike = u.type ? loaded.filter((l) => agrees(l, { type: u.type, color: u.color })) : [];
    // A source that names the tray names it: an empty one is unfed, never another spool's.
    const target = u.slot
      ? loaded.find((l) => l.slot === u.slot)
      : (alike.length === 1 ? alike[0] : undefined) ??
        (loaded.length === 1 && uses.length === 1 ? loaded[0] : undefined) ??
        (u.tool ? loaded.find((l) => l.slot === String(u.tool)) : undefined);
    if (!target) { unfed.push({ slot: u.slot ?? String(u.tool ?? 1), grams }); continue; }
    draws.push({ part_id: target.partId, grams, slot: target.slot, kind: "print" });
    if (u.type && !agrees(target, { type: u.type, color: u.color })) mismatches.push({ slot: target.slot, type: u.type, color: u.color });
  }
  return { draws, unfed, mismatches };
}

export interface PrintRow { outcome: string; share: string; file_ref: string | null; started_at: Date | null; ended_at: Date; status: string; drawn: unknown }

/** Everything settling a print touches, so the rule can be run against fakes. */
export interface DrawPorts {
  /** Claim the print's key: true for the one call that wins it. */
  claim(p: { key: string; outcome: "completed" | "failed"; share: number; file: string | null; startedAt: Date | null }): Promise<boolean>;
  row(key: string): Promise<PrintRow | null>;
  save(key: string, patch: { status: string; note: string | null; drawn?: unknown[] }): Promise<void>;
  /** A Cobblr job ran this print and draws (or drew) for it itself. */
  jobOwns(row: PrintRow): Promise<boolean>;
  machine(): Promise<string | null>;
  loaded(machineId: string): Promise<LoadedRef[]>;
  uses(row: PrintRow, key: string): Promise<FilamentUse[]>;
  /** Take grams off a spool; the stock action's answer. */
  take(partId: string, grams: number, reason: string, key: string): Promise<{ ok: boolean; skipped?: boolean; error?: string }>;
  ask(machineId: string, m: Mismatch): Promise<void>;
  /** A print used a slot with no spool named: a question held back for it is worth asking now. */
  wake?(machineId: string, slot: string): Promise<void>;
  /** Grams the printer's prime line takes before each print (purge-prime.ts); 0 when off. */
  primeGrams?(machineId: string): Promise<number>;
  /** The prime line as its own ledger line on the spool. */
  takePrime?(partId: string, grams: number, key: string): Promise<{ ok: boolean; skipped?: boolean; error?: string }>;
  now(): Date;
}

export async function settleWith(ports: DrawPorts, key: string): Promise<"drawn" | "pending" | "skipped" | "unknown" | "gone"> {
  const row = await ports.row(key);
  if (!row) return "gone";
  if (row.status !== "pending") return row.status as "drawn" | "skipped" | "unknown";
  const end = async (status: "drawn" | "skipped" | "unknown", note: string | null, drawn?: unknown[]) => { await ports.save(key, { status, note, ...(drawn ? { drawn } : {}) }); return status; };
  if (await ports.jobOwns(row)) return end("skipped", "a Cobblr job's own draw");
  const machine = await ports.machine();
  if (!machine) return end("unknown", "the printer is not linked to a machine record");
  const share = Number(row.share);
  if (!(share > 0)) return end("skipped", "it stopped before its first layer");
  const uses = await ports.uses(row, key);
  if (!uses.length) return ports.now().getTime() - new Date(row.ended_at).getTime() > PENDING_MS ? end("unknown", "no filament weight for this print was found") : "pending";
  const plan = allocate(await ports.loaded(machine), uses, share);
  const done = Array.isArray(row.drawn) ? (row.drawn as PrintDraw[]) : [];
  for (const d of plan.draws) {
    if (done.some((x) => x.part_id === d.part_id && x.slot === d.slot)) continue;
    const result = await ports.take(d.part_id, d.grams, `Print: ${row.file_ref ?? "a print"}`, key);
    const already = !result.ok && result.skipped && result.error === "already applied for this source";
    const external = !result.ok && result.skipped && (result.error ?? "").startsWith("externally tracked by ");
    if (!result.ok && !already && !external) {
      await ports.save(key, { status: "pending", note: null, drawn: done });
      throw new Error(result.error ?? "the stock change was refused");
    }
    if (!external) done.push(d);
  }
  // The prime line a printer draws before it prints counts as use, on the spool that
  // fed the most of this print (its own ledger line, once per print).
  const prime = ports.primeGrams && ports.takePrime ? await ports.primeGrams(machine) : 0;
  const lead = [...plan.draws].sort((a, b) => b.grams - a.grams)[0];
  if (prime > 0 && lead && !done.some((x) => x.slot === "prime")) {
    const result = await ports.takePrime!(lead.part_id, prime, key);
    if (result.ok || (result.skipped && result.error === "already applied for this source")) done.push({ part_id: lead.part_id, slot: "prime", grams: prime, kind: "prime" });
  }
  const note = plan.unfed.length ? `no spool loaded for ${plan.unfed.map((u) => `slot ${u.slot} (${u.grams} g)`).join(", ")}` : null;
  const status = await end("drawn", note, done);
  for (const u of plan.unfed) await ports.wake?.(machine, u.slot).catch(() => {});
  for (const m of plan.mismatches) await ports.ask(machine, m).catch(() => {});
  return status;
}

/** A print ended: claim its key, then settle. The claim is what makes it once. */
export async function noteEndedWith(ports: DrawPorts, p: { key: string; outcome: "completed" | "failed"; layer: number | null; total: number | null; file: string | null; startedAt: Date | null }): Promise<"drawn" | "pending" | "skipped" | "unknown" | "gone" | "already"> {
  const share = shareOf(p.outcome, p.layer, p.total);
  if (!(await ports.claim({ key: p.key, outcome: p.outcome, share, file: p.file, startedAt: p.startedAt }))) return "already";
  return settleWith(ports, p.key);
}

const stem = (name: string) => name.trim().replace(/\.(gcode|3mf)(\.\w+)?$/i, "").replace(/\.gcode$/i, "").toLowerCase();

/** A Cobblr job that ran this print and will draw (or drew) for it itself. */
async function jobsOwnDraw(db: Kysely<DigifabDB>, connId: string, serial: string, p: PrintRow): Promise<boolean> {
  if (p.outcome !== "completed") return false;
  const since = new Date((p.started_at ? new Date(p.started_at) : new Date(new Date(p.ended_at).getTime() - 24 * 3_600_000)).getTime() - 10 * 60_000);
  const job = await db.selectFrom("digifab_jobs").select(["material_part_id", "material_grams", "material_grams_by_tool", "status"])
    .where("connection_id", "=", connId).where("target_device", "=", serial)
    .where("sent_at", ">=", since).where("status", "in", ["sent", "printing", "completed", "paused"]).orderBy("sent_at", "desc").executeTakeFirst();
  if (!job) return false;
  const byTool = Array.isArray(job.material_grams_by_tool) ? (job.material_grams_by_tool as number[]) : [];
  return !!job.material_part_id || Number(job.material_grams) > 0 || byTool.some((g) => g > 0);
}

export function tenantDrawPorts(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string): DrawPorts {
  const where = (key: string) => ({ connection_id: connId, serial, print_key: key });
  return {
    async claim(p) {
      const row = await db.insertInto("digifab_print_draws")
        .values({ connection_id: connId, serial, print_key: p.key, outcome: p.outcome, share: String(p.share), file_ref: p.file, started_at: p.startedAt })
        .onConflict((oc) => oc.columns(["connection_id", "serial", "print_key"]).doNothing())
        .returning("print_key").executeTakeFirst();
      return !!row;
    },
    row: async (key) => (await db.selectFrom("digifab_print_draws").selectAll().where("connection_id", "=", connId).where("serial", "=", serial).where("print_key", "=", key).executeTakeFirst()) ?? null,
    async save(key, patch) {
      await db.updateTable("digifab_print_draws").set({ status: patch.status, note: patch.note, ...(patch.drawn ? { drawn: JSON.stringify(patch.drawn) } : {}), updated_at: new Date() })
        .where("connection_id", "=", where(key).connection_id).where("serial", "=", serial).where("print_key", "=", key).execute();
    },
    jobOwns: (row) => jobsOwnDraw(db, connId, serial, row),
    async machine() {
      return (await db.selectFrom("digifab_device_links").select("machine_id").where("connection_id", "=", connId).where("remote_device_id", "=", serial).executeTakeFirst())?.machine_id ?? null;
    },
    async loaded(machineId) {
      return (await loadedSpoolsForMachine(orgId, machineId)).map((l) => ({ slot: l.slot ?? "", partId: l.spool.id, material: l.material, color: l.color })).filter((l) => l.slot);
    },
    async uses(row, key) {
      if (row.file_ref) {
        const wanted = stem(row.file_ref);
        const rows = await db.selectFrom("digifab_library").select(["name", "metadata"]).orderBy("updated_at", "desc").limit(500).execute();
        const hit = rows.find((r) => stem(r.name) === wanted);
        const uses = hit ? usesFromSlice(hit.metadata) : [];
        if (uses.length) return uses;
      }
      const taskId = cloudTaskIdOf(key);
      if (!taskId) return [];
      const task = await db.selectFrom("digifab_bambu_tasks").select("raw").where("connection_id", "=", connId).where("task_id", "=", taskId).executeTakeFirst();
      if (!task) return [];
      const machine = await this.machine();
      const slots = machine ? ((await db.selectFrom("digifab_machine_slots").select("slots").where("machine_id", "=", machine).executeTakeFirst())?.slots ?? 1) : 1;
      return usesFromCloudTask(task.raw, String(Math.max(1, slots)));
    },
    async take(partId, grams, reason, key) {
      const result = normaliseActionResult(await stockWrite({
        why: "The print’s measured extrusion or recorded file consumption is drawn once from its linked spool; the source receipt prevents a second draw.",
        orgId, userId: null, entity: { kind: THING_KIND, id: partId },
        args: { partId, delta: -grams, unit: "g", reason },
        key: { once: true, sourceKind: PRINT_SOURCE, sourceId: `${connId}:${serial}:${key}` },
        event: { name: "digifab.print.consumed", payload: { printKey: key }, authMethod: "system" },
      }), "inventory:adjust-stock");
      return result.ok ? { ok: true } : { ok: false, skipped: result.skipped, error: result.error };
    },
    async ask(machineId, m) {
      const all = await spoolCandidates(orgId);
      await askNow(db, orgId, machineId, { slot: m.slot, type: m.type, color: m.color, why: "print", candidates: rankForQuestion({ type: m.type, color: m.color }, all, machineId), colorMatched: rankCandidates({ type: m.type, color: m.color }, all, machineId).length > 0 });
    },
    async wake(machineId, slot) { if (await wakeQuestion(db, machineId, slot)) await sendWaitingQuestions(db, orgId); },
    primeGrams: async (machineId) => (await purgeSettings(db, machineId)).prime_g,
    takePrime: (partId, grams, key) => takeOffSpool(orgId, partId, grams, "prime", "Prime line", `${connId}:${serial}:${key}`),
    now: () => new Date(),
  };
}

export async function settlePending(db: Kysely<DigifabDB>, orgId: string): Promise<void> {
  const rows = await db.selectFrom("digifab_print_draws").select(["connection_id", "serial", "print_key"]).where("status", "=", "pending").orderBy("created_at").limit(100).execute();
  for (const r of rows) {
    try { await settleWith(tenantDrawPorts(db, orgId, r.connection_id, r.serial), r.print_key); }
    catch (error) { platform().health.notePassFailure("digifab.print-draws", orgId, error); }
  }
}

// PERMANENT RECONCILE: a print's grams may land after it ends (the cloud history
// is a little late) or a stock write may have failed; each visit settles what waits.
export function registerPrintDrawRecovery(): void {
  // SAYS-WHY: draws use keyed stockWrite with the file’s measured consumption rule. Draw markers acknowledge those receipts; unchanged progress adds no history line.
  platform().sweeps.register(narrowSweep({
    name: "digifab.print-draws", module: "digifab", everyMs: 30_000, firstAfterMs: 15_000,
    visit: async ({ orgId, db }) => settlePending(db as Kysely<DigifabDB>, orgId),
  }, async ({ db }) => !!await (db as Kysely<DigifabDB>).selectFrom("digifab_print_draws").select("print_key").where("status", "=", "pending").limit(1).executeTakeFirst()));
}

/** A print on a Bambu printer ended (the report went from printing or paused to
 *  completed or failed): claim it and settle. Best effort; the sweep finishes it. */
export async function noteBambuPrintEnded(db: Kysely<DigifabDB>, orgId: string, connId: string, serial: string, ended: { outcome: "completed" | "failed"; report: Record<string, unknown>; file: string | null; startedAt: Date | null; refreshTasks?: () => Promise<void> }): Promise<void> {
  const key = printKeyOf(ended.report) ?? (ended.startedAt ? `start:${Math.floor(ended.startedAt.getTime() / 1000)}` : null);
  if (!key) return;
  const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const result = await noteEndedWith(tenantDrawPorts(db, orgId, connId, serial), { key, outcome: ended.outcome, layer: num(ended.report.layer_num), total: num(ended.report.total_layer_num), file: ended.file, startedAt: ended.startedAt });
  if (result === "already") return;
  if (result === "pending" && ended.refreshTasks) setTimeout(() => { void ended.refreshTasks!().catch(() => {}); }, 45_000).unref?.();
}
