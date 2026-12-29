// Carrying a cutover out: each record to the module that owns it, by its
// outside id, and then the report, whose landed side is read back from the
// records themselves and never from what this file thinks it wrote.

import { createHash, randomUUID } from "node:crypto";
import { platform } from "@cobblr/platform-contract";
import { isActionRefusal } from "@cobblr/platform-contract/action-refusal";
import { CUTOVER_TEMPLATES, cutoverLoader, type CutoverEntity, type CutoverLoader, type CutoverTemplate, type CutoverValues } from "@cobblr/platform-contract/cutover";
import type { ImportDb } from "../db.js";
import type { CutoverWork, Problem, WorkRecord } from "./cutover-read.js";
import { tidy, totalsOf } from "./cutover-read.js";
import { splitPath } from "./sheet-plan.js";

export const CUTOVER_QUEUE = "core-import.cutover";
/** Well inside the queue's lock, so a job never runs beside its replacement. */
const CHUNK_MS = 4 * 60_000;
const PLACE = "core-locations:location";
const PROBLEMS_KEPT = 500;

export interface Loaded { values: CutoverValues; lines: CutoverValues[] }

export interface EntityReport {
  entity: CutoverEntity;
  label: string;
  in_file: number;
  created: number;
  updated: number;
  unchanged: number;
  refused: number;
  landed: number;
  /** Loaded from this source before and not in these files. */
  no_longer_in_file: number;
  totals: Array<{ key: string; label: string; money: boolean; file: number; landed: number | null; same: boolean }>;
  /** Nothing in the workspace takes this in yet, said in words. */
  held: string | null;
}
export interface CutoverReport {
  entities: EntityReport[];
  /** Every count and total landed as the files have it. */
  ties: boolean;
  problems: Problem[];
  problem_count: number;
  /** Against the last finished run from this source, landed figure by figure. */
  last: { run_id: string; at: string; mode: "practice" | "real"; same: boolean; differences: string[] } | null;
}

const dbFor = async (orgId: string) => (await platform().tenants.getDb(orgId)) as ImportDb;
/** What a load brings in, by content: the same files read with the same
 *  columns give the same one, and a file, a row or a column changed does not. */
export const workFingerprint = (work: Pick<CutoverWork, "entities">): string =>
  createHash("sha256").update(JSON.stringify(CUTOVER_TEMPLATES.map((t) => [t.entity, work.entities[t.entity] ?? []]))).digest("hex").slice(0, 32);

export const hashOf = (r: Loaded) => createHash("sha256").update(JSON.stringify(r)).digest("hex").slice(0, 32);

const HELD: Partial<Record<CutoverEntity, string>> = {
  customers: "Turn on Sales to bring customers in.",
  vendors: "Turn on Purchases to bring vendors in.",
  parts: "Turn on Inventory to bring parts in.",
  stock: "Turn on Inventory to bring stock in.",
  "customer-parts": "Turn on Customer Material to bring customers' own parts in.",
  "open-orders": "Turn on Sales to bring open orders in.",
  "open-jobs": "Nothing in this workspace keeps jobs yet, so these were counted and not loaded.",
  receivables: "Nothing in this workspace keeps what customers owe yet, so these were counted and not loaded.",
  payables: "Nothing in this workspace keeps what you owe yet, so these were counted and not loaded.",
};

async function loadersHere(orgId: string): Promise<Map<CutoverEntity, CutoverLoader>> {
  const kinds = new Set((await platform().entities.listKindsForOrg(orgId)).map((k) => k.id));
  return new Map(CUTOVER_TEMPLATES.flatMap((t) => { const l = cutoverLoader(t.entity); return l && kinds.has(l.kind) ? [[t.entity, l] as const] : []; }));
}

/** Places by path, made as they are first named. */
async function placeFinder(orgId: string) {
  const all = (await platform().entities.listAll(orgId, PLACE, {}, undefined, { cap: 20_000 })).items;
  const under = (parent: string | null, name: string) => `${parent ?? ""}/${name.trim().toLowerCase()}`;
  const by = new Map(all.map((l) => [under((l.fields?.parent_id as string | null | undefined) ?? null, String(l.fields?.name ?? l.title)), l.id]));
  const writer = await platform().entities.getWriter(orgId, PLACE);
  return async (path: string): Promise<string> => {
    let parent: string | null = null;
    for (const name of splitPath(path)) {
      const key = under(parent, name);
      let id: string | undefined = by.get(key);
      if (!id) {
        if (!writer) throw new Error("Places are not available in this workspace.");
        id = await writer.create(orgId, { name, ...(parent ? { parent_id: parent } : {}) });
        by.set(key, id);
      }
      parent = id;
    }
    return parent!;
  };
}

class Unknown extends Error {}

/** Load what the run still has to do. True when it is all done, false when the
 *  time is up and another job should carry on. */
export async function loadRecords(p: { target: string; userId: string | null; source: string; runId: string; work: CutoverWork; until: number }): Promise<boolean> {
  const db = await dbFor(p.target);
  const loaders = await loadersHere(p.target);
  const placeOf = await placeFinder(p.target);
  const ids = async (entity: CutoverEntity) => new Map((await db.selectFrom("core_import_external_ids").selectAll().where("source", "=", p.source).where("entity", "=", entity).execute()).map((x) => [x.external_id.toLowerCase(), x]));
  const known = new Map<CutoverEntity, Awaited<ReturnType<typeof ids>>>();
  const idsOf = async (e: CutoverEntity) => { const had = known.get(e); if (had) return had; const m = await ids(e); known.set(e, m); return m; };

  for (const t of CUTOVER_TEMPLATES) {
    const loader = loaders.get(t.entity);
    const records = p.work.entities[t.entity];
    if (!loader || !records?.length) continue;
    const mine = await idsOf(t.entity);
    const there = await loader.present(p.target, [...mine.values()].map((x) => x.record_id));
    // A part with no place is held by the part's own record, so it goes first.
    const inOrder = t.entity === "stock" ? [...records].sort((a, b) => Number(!!a.values.location) - Number(!!b.values.location)) : records;

    const refsOf = async (values: CutoverValues, lines: boolean) => {
      const out: Record<string, string> = {};
      for (const c of t.columns) {
        const said = values[c.key];
        if (said === null || said === undefined || said === "" || !!c.line !== lines) continue;
        if (c.key === "location") { out.location = await placeOf(String(said)); continue; }
        const names = c.names ?? (t.entity === "open-orders" && c.key === "part_number" ? "parts" : undefined);
        if (!names) continue;
        const hit = (await idsOf(names)).get(String(said).toLowerCase());
        if (hit?.loaded) out[c.key] = hit.record_id;
        // Only a column that must name a record refuses the row; a part number
        // on an order line may be something never stocked.
        else if (c.names && (c.required || loaders.has(names))) throw new Unknown(!loaders.has(names) ? HELD[names]! : `${c.label} ${said} is not in the ${CUTOVER_TEMPLATES.find((x) => x.entity === names)!.label.toLowerCase()} that came in.`);
      }
      return out;
    };

    for (const r of inOrder) {
      const key = r.external_id.toLowerCase();
      const had = mine.get(key);
      if (had?.run_id === p.runId && had.outcome) continue;
      if (Date.now() > p.until) return false;
      const now: Loaded = { values: r.values, lines: r.lines };
      const hash = hashOf(now);
      const still = !!had?.loaded && there.has(had.record_id);
      const mark = (set: Record<string, unknown>) => db.updateTable("core_import_external_ids").set({ run_id: p.runId, updated_at: new Date(), ...set })
        .where("source", "=", p.source).where("entity", "=", t.entity).where("external_id", "=", had?.external_id ?? r.external_id).execute();
      if (still && had!.loaded_hash === hash) { await mark({ outcome: "unchanged", problem: null }); continue; }
      const record_id = had?.record_id ?? randomUUID();
      if (!had) {
        await db.insertInto("core_import_external_ids").values({ source: p.source, entity: t.entity, external_id: r.external_id, record_id, loaded: null, loaded_hash: null, run_id: null, outcome: null, problem: null }).execute();
      }
      try {
        const line_refs = [];
        for (const l of r.lines) line_refs.push(await refsOf(l, true));
        const done = await loader.load({ orgId: p.target, userId: p.userId, source: p.source }, {
          external_id: r.external_id, record_id, values: r.values, lines: r.lines,
          before: still ? had!.loaded!.values : null, lines_before: still ? had!.loaded!.lines : null,
          refs: await refsOf(r.values, false), line_refs,
        });
        await mark({ record_id: done.record_id, loaded: JSON.stringify(now), loaded_hash: hash, outcome: still ? "updated" : "created", problem: null });
        mine.set(key, { source: p.source, entity: t.entity, external_id: had?.external_id ?? r.external_id, record_id: done.record_id, loaded: now, loaded_hash: hash, run_id: p.runId, outcome: "created", problem: null, updated_at: new Date() });
      } catch (e) {
        if (!(e instanceof Unknown) && !isActionRefusal(e)) console.error(`[core-import] cutover ${p.runId}: ${t.entity} ${r.external_id}:`, e);
        await mark({ outcome: "refused", problem: e instanceof Unknown || isActionRefusal(e) ? (e as Error).message : `It could not be saved: ${(e as Error).message}` });
      }
    }
  }
  return true;
}

function entityReport(t: CutoverTemplate, records: readonly WorkRecord[]): EntityReport {
  const file = totalsOf(t, records);
  return {
    entity: t.entity, label: t.label, in_file: records.length, created: 0, updated: 0, unchanged: 0, refused: 0, landed: 0, no_longer_in_file: 0, held: null,
    totals: t.totals.map((x) => ({ key: x.key, label: x.label, money: !!x.money, file: file[x.key]!, landed: null, same: false })),
  };
}

export async function reportOn(p: { target: string; source: string; runId: string; work: CutoverWork }): Promise<Omit<CutoverReport, "last">> {
  const db = await dbFor(p.target);
  const loaders = await loadersHere(p.target);
  const entities: EntityReport[] = [];
  const problems: Problem[] = [...p.work.problems];
  for (const t of CUTOVER_TEMPLATES) {
    const records = p.work.entities[t.entity];
    if (!records) continue;
    const e = entityReport(t, records);
    entities.push(e);
    const loader = loaders.get(t.entity);
    if (!loader) { e.held = HELD[t.entity] ?? "Nothing here takes these in."; continue; }
    const rows = await db.selectFrom("core_import_external_ids").select(["external_id", "record_id", "run_id", "outcome", "problem", "loaded_hash"]).where("source", "=", p.source).where("entity", "=", t.entity).execute();
    const now = rows.filter((x) => x.run_id === p.runId);
    for (const x of now) if (x.outcome) e[x.outcome]++;
    e.no_longer_in_file = rows.filter((x) => x.run_id !== p.runId && x.loaded_hash).length;
    const at = new Map(records.map((r) => [r.external_id.toLowerCase(), r.row]));
    problems.push(...now.filter((x) => x.outcome === "refused").map((x) => ({ sheet: t.label, row: at.get(x.external_id.toLowerCase()) ?? 0, problem: `${x.external_id}: ${x.problem}` })));
    const ids = [...new Set(now.filter((x) => x.outcome !== "refused").map((x) => x.record_id))];
    e.landed = (await loader.present(p.target, ids)).size;
    const landed = await loader.totals(p.target, ids);
    for (const x of e.totals) { x.landed = tidy(landed[x.key] ?? 0, x.money); x.same = x.landed === x.file; }
  }
  const ties = entities.length > 0 && !problems.length && entities.every((e) => !e.held && e.landed === e.in_file && e.totals.every((x) => x.same));
  return { entities, ties, problems: problems.slice(0, PROBLEMS_KEPT), problem_count: problems.length };
}

/** Where two runs' landed figures differ, each in words. */
export function differences(a: CutoverReport, b: Pick<CutoverReport, "entities">): string[] {
  const out: string[] = [];
  for (const t of CUTOVER_TEMPLATES) {
    const x = a.entities.find((e) => e.entity === t.entity);
    const y = b.entities.find((e) => e.entity === t.entity);
    if (!x && !y) continue;
    if ((x?.landed ?? 0) !== (y?.landed ?? 0)) out.push(`${t.label}: ${x?.landed ?? 0} then, ${y?.landed ?? 0} now`);
    for (const f of t.totals) {
      const was = x?.totals.find((z) => z.key === f.key)?.landed ?? 0;
      const is = y?.totals.find((z) => z.key === f.key)?.landed ?? 0;
      if (was !== is) out.push(`${t.label}, ${f.label.toLowerCase()}: ${was} then, ${is} now`);
    }
  }
  return out;
}

/** The workspace a run works in. A run's row is the workspace's own data (a
 *  backup restores it as written), so the id it holds is never acted on: a real
 *  load is this workspace, and a practice is whatever its address names now. */
export async function targetOf(orgId: string, run: { mode: string; target_slug: string | null }): Promise<string | null> {
  if (run.mode === "real") return orgId;
  const there = run.target_slug ? await platform().orgs.idOfSlug(run.target_slug) : null;
  return there === orgId ? null : there;
}

export async function runCutover(orgId: string, runId: string): Promise<void> {
  const db = await dbFor(orgId);
  const run = await db.selectFrom("core_import_cutover_runs").selectAll().where("id", "=", runId).executeTakeFirst();
  if (!run?.work || run.status === "done" || run.status === "failed" || run.discarded_at) return;
  const target = await targetOf(orgId, run);
  if (!target) {
    await db.updateTable("core_import_cutover_runs").set({ status: "failed", work: null, error: "The practice workspace is not there any more. Practise again.", finished_at: new Date() }).where("id", "=", runId).execute();
    return;
  }
  await db.updateTable("core_import_cutover_runs").set({ status: "running" }).where("id", "=", runId).execute();
  try {
    const finished = await loadRecords({ target, userId: run.created_by, source: run.source, runId, work: run.work, until: Date.now() + CHUNK_MS });
    if (!finished) {
      await platform().queue.enqueue({ orgId, queue: CUTOVER_QUEUE, payload: { runId } });
      return;
    }
    const report = await reportOn({ target, source: run.source, runId, work: run.work });
    const before = await db.selectFrom("core_import_cutover_runs").select(["id", "created_at", "mode", "report"]).where("source", "=", run.source).where("status", "=", "done").where("id", "!=", runId).orderBy("created_at", "desc").limit(1).executeTakeFirst();
    const differs = before?.report ? differences(before.report, report) : [];
    const last = before?.report ? { run_id: before.id, at: before.created_at.toISOString(), mode: before.mode, same: differs.length === 0, differences: differs } : null;
    await platform().activity.transaction(orgId, db, async (trx, log) => {
      // jsonb-replace-ok: the run's own report, written once as it finishes
      await trx.updateTable("core_import_cutover_runs").set({ status: "done", report: JSON.stringify({ ...report, last }), work: null, finished_at: new Date() }).where("id", "=", runId).execute();
      await log({ orgId, userId: run.created_by, action: run.mode === "real" ? "cutover_loaded" : "cutover_practised", ref: { module: "core-import", entityType: "cutover_run", entityId: runId }, diff: { source: run.source, ties: report.ties, problems: report.problem_count } });
    });
  } catch (e) {
    console.error(`[core-import] cutover ${runId}:`, e);
    await db.updateTable("core_import_cutover_runs").set({ status: "failed", error: `It stopped: ${(e as Error).message}. Run it again: what is already in is not loaded twice.`, finished_at: new Date() }).where("id", "=", runId).execute();
  }
}

export function registerCutoverWorker(): void {
  platform().queue.registerWorker(CUTOVER_QUEUE, async (job) => {
    const runId = job.payload.runId;
    if (typeof runId === "string") await runCutover(job.orgId, runId);
  });
}
