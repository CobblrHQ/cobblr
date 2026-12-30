import { outsideDisposition } from "@cobblr/platform-contract/quality-disposition";
// What stops a job: platform().blocks asked before it goes to the floor, before its
// next step starts, work is counted at it, or a run of it is made. A step already
// under way may finish; nothing new begins. This is the ONE gate: every path that
// releases, starts or reports work on a job goes through assertMayGo.
//
// A job is stopped by a stop on itself, on the machine a step uses, and on the
// record it was made FOR: a customer's order on hold holds its job. Which record
// that is stands on the run (its source) and on a routing made for one record.

import { ActionRefusal, blockDecision, isRecordId, platform, type BlockRef, type RecordBlock } from "@cobblr/platform-contract";
import type { Kysely } from "kysely";
import type { BuildsDB } from "./db.js";

type Db = Kysely<BuildsDB>;
const BUILD = "builds:build";

export interface MayGo {
  /** The act: a step starts or a run is made (start), or work is counted at a step (report). */
  act?: "start" | "report";
  /** Reporting work already started, including work whose timer was stopped. */
  continuing?: boolean;
  /** The run it is about, so the record that run is for is asked too. */
  plannedId?: string;
  /** Other records the step uses, such as the machine it runs on: a stop on any of them stops it. */
  resources?: readonly BlockRef[];
  /** The caller says it knows about a stop that may be gone past ("said_so"): the stops it went past
   *  come back, and the caller records each one on its own cause. */
  knowing?: boolean;
  db?: unknown;
}

export interface RunOf { build_id: string; planned_id?: string }

/** The records each of these runs was made for. A portion is for what the job it was split from is for. */
async function readMadeFor(db: Db, runs: readonly RunOf[]): Promise<BlockRef[][]> {
  if (!runs.length) return [];
  const builds = new Map((await db.selectFrom("builds_builds").select(["id", "metadata"]).where("id", "in", [...new Set(runs.map((r) => r.build_id))]).execute())
    .map((b) => [b.id, (b.metadata as { made_for?: { kind?: unknown; id?: unknown } } | null)?.made_for]));
  const plans = await db.selectFrom("builds_planned").select(["id", "build_id", "parent_id", "source_kind", "source_id", "asked_plan"]).where("build_id", "in", [...new Set(runs.map((r) => r.build_id))]).execute();
  const byId = new Map(plans.map((p) => [p.id, p]));
  return runs.map((run) => {
    const own = builds.get(run.build_id);
    const refs: BlockRef[] = [];
    const add = (kind: unknown, id: unknown) => {
      if (typeof kind === "string" && typeof id === "string" && isRecordId(id) && !refs.some((r) => r.kind === kind && r.id === id)) refs.push({ kind, id });
    };
    // A recipe is made for many; only a routing kept for one record is stopped by what all its runs are for.
    if (own) add(own.kind, own.id);
    let at = run.planned_id ? byId.get(run.planned_id) : undefined;
    for (let hops = 0; at && hops < 50; hops++) {
      add(at.source_kind, at.source_id);
      if (at.asked_plan) add(at.asked_plan.made_for.kind, at.asked_plan.made_for.id);
      at = at.parent_id ? byId.get(at.parent_id) : undefined;
    }
    if (!run.planned_id && own) for (const p of plans) if (p.build_id === run.build_id) add(p.source_kind, p.source_id);
    return refs;
  });
}

async function orderKinds(orgId: string, refs: readonly BlockRef[]): Promise<Set<string>> {
  const kinds = [...new Set(refs.map((r) => r.kind))];
  const orders = await Promise.all(kinds.map(async (kind) => {
    const base = await platform().entities.baseKindOf(orgId, kind);
    return (await platform().entities.getKind(base))?.profile === "vendor-order" ? [kind, base] : [];
  }));
  return new Set(orders.flat());
}

const tenant = async (orgId: string, db: unknown): Promise<Db> => (db ?? (await platform().tenants.getDb(orgId))) as Db;

/** The stops that shut this job, or throw the sentence that says why not. Returns the stops the caller knowingly went past. */
export async function assertMayGo(orgId: string, buildId: string, o: MayGo = {}): Promise<RecordBlock[]> {
  const db = await tenant(orgId, o.db);
  const [forWhat] = await madeFor(db, [{ build_id: buildId, planned_id: o.plannedId }]);
  const theirs = new Set((forWhat ?? []).map((r) => r.id));
  const answer = await platform().blocks.read(orgId, { refs: [{ kind: BUILD, id: buildId }, ...(forWhat ?? []), ...(o.resources ?? [])], db });
  const orders = await orderKinds(orgId, answer.blocks.filter((b) => theirs.has(b.on.id)).map((b) => b.on));
  const blocks = outsideDisposition(orgId, buildId, answer.blocks).map((b) => {
    if (!theirs.has(b.on.id)) return b;
    const finishing = orders.has(b.on.kind) && o.continuing && o.act === "report";
    return { ...b, acts: finishing ? b.acts.filter((a) => a !== "report") : b.acts, sentence: `What this job is for is stopped. ${b.sentence}` };
  });
  const { refusal, knew } = blockDecision({ ...answer, blocks }, { act: o.act ?? "start", knowing: !!o.knowing });
  if (refusal) throw new ActionRefusal(refusal);
  return knew;
}

/** What a screen shows on a job that may not go on. */
export interface JobStop {
  /** "On hold (HOLD-0004): deposit not paid." */
  sentence: string;
  /** The stopped record when it is not the job itself: "SO-1004", with its page. */
  on: { title: string; url: string | null } | null;
  /** The stop's own page, where it is lifted. */
  url: string | null;
  cleared_by: string;
  /** Whether it stops a start, and a count. */
  start: boolean;
  report: boolean;
}

/** The stop on each of these runs, or null: read once for a whole list, with the same refs the gate asks. */
export async function stopsOn(orgId: string, db: Db, runs: readonly RunOf[]): Promise<Array<JobStop | null>> {
  if (!runs.length) return [];
  const refs = (await madeFor(db, runs)).map((r, i) => [{ kind: BUILD, id: runs[i]!.build_id }, ...r]);
  const all = new Map(refs.flat().map((r) => [`${r.kind}:${r.id}`, r]));
  const { blocks, unchecked } = await platform().blocks.read(orgId, { refs: [...all.values()], db });
  const shut = blocks.filter((b) => b.acts.includes("start") || b.acts.includes("report"));
  const unread: JobStop | null = unchecked.length ? { sentence: "Whether this is on hold could not be read, so it can't go on yet.", on: null, url: null, cleared_by: "", start: true, report: true } : null;
  if (!shut.length) return runs.map(() => unread);
  const orders = await orderKinds(orgId, shut.filter((b) => b.on.kind !== BUILD).map((b) => b.on));
  const pages = new Map((await platform().entities.lookupMany(orgId, shut.flatMap((b) => [b.source, b.on]))).map((e) => [e.id, { title: e.title, url: e.detailUrl ?? null }]));
  return refs.map((mine, i) => {
    const here = shut.filter((b) => mine.some((r) => r.id === b.on.id));
    const b = here[0];
    if (!b) return unread;
    const on = b.on.id === runs[i]!.build_id ? null : pages.get(b.on.id) ?? { title: "What this job is for", url: null };
    return { sentence: here.map((x) => x.sentence).join(" "), on, url: pages.get(b.source.id)?.url ?? null, cleared_by: b.clearedBy, start: here.some((x) => x.acts.includes("start")), report: here.some((x) => !orders.has(x.on.kind) && x.acts.includes("report")) };
  });
}

export async function startRefusal(orgId: string, buildId: string, db?: unknown): Promise<string | null> {
  try {
    await assertMayGo(orgId, buildId, { db });
    return null;
  } catch (e) {
    if (e instanceof ActionRefusal) return e.message;
    throw e;
  }
}

export async function assertMayStart(orgId: string, buildId: string, plannedId?: string | null): Promise<void> {
  await assertMayGo(orgId, buildId, { plannedId: plannedId ?? undefined });
}

export async function madeFor(db: Db, runs: readonly RunOf[]): Promise<BlockRef[][]> {
  return platform().recordAccess.enforcingRead(null, db, (systemDb) => readMadeFor(systemDb as Db, runs));
}
