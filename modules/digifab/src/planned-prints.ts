// What is planned to print, read from the workspace's projects: a task linked
// to a printer with "prints-on" is that printer's "up next" until a real job
// is queued for it. Digifab reads tasks only through the platform (the
// pairings and the entity resolver), never the projects tables, and a planned
// print never starts anything: a job made for it goes through the one start
// gate like any other.
import type { Kysely } from "kysely";
import { platform, type EntityViewer } from "@cobblr/platform-contract";
import type { DigifabDB } from "./db.js";
import { poolGroupCondition } from "./pool-groups.js";

export const PRINTS_ON = "prints-on";
const TASK_KIND = "projects:task";
const PROJECT_KIND = "projects:project";
const MACHINE_KIND = "machines:machine";
const POOL_KIND = "digifab:pool";
const FILE_KIND = "digifab:print-file";
export const PRINTS_FILE = "prints-file";
const OVER = new Set(["done", "cancelled"]);
const PRIORITY_ORDER: Record<string, number> = { urgent: 0, high: 1, med: 2, low: 3 };
const ENDED = ["completed", "failed", "cancelled"];

export interface PlannedPrint {
  task_id: string;
  title: string;
  project: { id: string; name: string } | null;
  status: string | null;
  priority: string | null;
  due_date: string | null;
  /** Nothing the task waits on is still open. */
  ready: boolean;
  /** What it still waits on, by name. */
  waiting_on: string[];
  /** The file it prints (a link, "prints-file"), with what its slice says: seconds, grams and material, where known. */
  file: { id: string; name: string } | null;
  estimated_sec: number | null;
  filament_g: number | null;
  material: string | null;
  /** The pool it is linked to, when it names a pool and not one printer. */
  pool: { id: string; name: string } | null;
  /** The owner's own place for it in the order, when set. */
  position: number | null;
  /** Every printer it could print on: the one linked, or each printer of the pool. */
  printers: Array<{ machine_id: string | null; name: string; connection_id: string; device_id: string }>;
}

type Wait = { name?: unknown; open?: unknown };

/** Ready work first, then the task's own priority, then the nearest due date, then the project's own list order. */
export function rankPlanned<T extends { ready: boolean; priority: string | null; due_date: string | null; project: { name: string } | null; order: number }>(a: T, b: T): number {
  if (a.ready !== b.ready) return a.ready ? -1 : 1;
  const pa = PRIORITY_ORDER[a.priority ?? ""] ?? 4;
  const pb = PRIORITY_ORDER[b.priority ?? ""] ?? 4;
  if (pa !== pb) return pa - pb;
  if (a.due_date !== b.due_date) return a.due_date == null ? 1 : b.due_date == null ? -1 : a.due_date < b.due_date ? -1 : 1;
  const byProject = (a.project?.name ?? "").localeCompare(b.project?.name ?? "");
  return byProject || a.order - b.order;
}

export interface PlannedPrints {
  /** Every open print task on a printer or pool, in the one order to do them. */
  items: PlannedPrint[];
  /** The same, for one printer card. */
  on(connectionId: string, deviceId: string): PlannedPrint[];
}

const NONE: PlannedPrints = { items: [], on: () => [] };
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The owner's order wins where it is set (in that order, ahead of the rest); the rest keep the computed rank. */
function byPlace(a: { position: number | null }, b: { position: number | null }): number | null {
  if (a.position != null && b.position != null) return a.position - b.position;
  if (a.position != null) return -1;
  if (b.position != null) return 1;
  return null;
}

/** A failed read leaves the floor without a plan, never without the floor. */
export async function plannedPrints(db: Kysely<DigifabDB>, orgId: string, viewer: EntityViewer): Promise<PlannedPrints> {
  try {
    const [links, pools, members] = await Promise.all([
      db.selectFrom("digifab_device_links").select(["connection_id", "remote_device_id", "machine_id"]).execute(),
      db.selectFrom("digifab_pools").where(poolGroupCondition()).select(["id", "name"]).execute(),
      db.selectFrom("digifab_pool_members").select(["pool_id", "connection_id", "remote_device_id"]).execute(),
    ]);
    const machineIds = [...new Set(links.map((l) => l.machine_id))];
    const poolIds = pools.map((p) => p.id);
    const [onMachines, onPools] = await Promise.all([
      machineIds.length ? platform().pairings.findByTargets({ orgId, sourceKind: TASK_KIND, targetKind: MACHINE_KIND, targetIds: machineIds, relationshipKind: PRINTS_ON }) : [],
      poolIds.length ? platform().pairings.findByTargets({ orgId, sourceKind: TASK_KIND, targetKind: POOL_KIND, targetIds: poolIds, relationshipKind: PRINTS_ON }) : [],
    ]);
    if (!onMachines.length && !onPools.length) return NONE;
    const taskIds = [...new Set([...onMachines, ...onPools].map((p) => p.sourceId))];
    const [tasks, queued, machines, filePairs, order] = await Promise.all([
      platform().entities.lookupMany(orgId, taskIds.map((id) => ({ kind: TASK_KIND, id })), viewer),
      db.selectFrom("digifab_jobs").select("linked_task_id").where("linked_task_id", "in", taskIds).where("status", "not in", ENDED).execute(),
      machineIds.length ? platform().entities.lookupMany(orgId, machineIds.map((id) => ({ kind: MACHINE_KIND, id })), viewer) : [],
      platform().pairings.findBySources({ orgId, sourceKind: TASK_KIND, sourceIds: taskIds, targetKind: FILE_KIND, relationshipKind: PRINTS_FILE }),
      db.selectFrom("digifab_planned_order").select(["task_id", "position"]).execute(),
    ]);
    const hasJob = new Set(queued.map((j) => j.linked_task_id));
    const open = tasks.filter((t) => !OVER.has(String(t.fields?.status ?? "")) && !hasJob.has(t.id));
    const projectIds = [...new Set(open.map((t) => t.fields?.project_id).filter((id): id is string => typeof id === "string" && !!id))];
    const fileIds = [...new Set(filePairs.map((f) => f.targetId))];
    const [projects, files] = await Promise.all([
      projectIds.length ? platform().entities.lookupMany(orgId, projectIds.map((id) => ({ kind: PROJECT_KIND, id })), viewer) : [],
      fileIds.length ? platform().entities.lookupMany(orgId, fileIds.map((id) => ({ kind: FILE_KIND, id })), viewer) : [],
    ]);
    const projectName = new Map(projects.map((p) => [p.id, p.title]));
    const machineName = new Map(machines.map((m) => [m.id, m.title]));
    const fileById = new Map(files.map((f) => [f.id, f]));
    const fileOf = new Map(filePairs.map((f) => [f.sourceId, f.targetId]));
    const place = new Map(order.map((o) => [o.task_id, o.position]));
    const poolName = new Map(pools.map((p) => [p.id, p.name]));
    const printersOf = (taskId: string) => {
      const out = new Map<string, PlannedPrint["printers"][number]>();
      for (const p of onMachines) {
        if (p.sourceId !== taskId) continue;
        for (const l of links.filter((x) => x.machine_id === p.targetId)) out.set(`${l.connection_id}:${l.remote_device_id}`, { machine_id: l.machine_id, name: machineName.get(l.machine_id) ?? "", connection_id: l.connection_id, device_id: l.remote_device_id });
      }
      for (const p of onPools) {
        if (p.sourceId !== taskId) continue;
        for (const m of members.filter((x) => x.pool_id === p.targetId)) {
          const link = links.find((l) => l.connection_id === m.connection_id && l.remote_device_id === m.remote_device_id);
          out.set(`${m.connection_id}:${m.remote_device_id}`, { machine_id: link?.machine_id ?? null, name: (link && machineName.get(link.machine_id)) || m.remote_device_id, connection_id: m.connection_id, device_id: m.remote_device_id });
        }
      }
      return [...out.values()];
    };
    const poolOf = (taskId: string) => {
      const hit = onPools.find((p) => p.sourceId === taskId);
      return hit ? { id: hit.targetId, name: poolName.get(hit.targetId) ?? "" } : null;
    };
    const ranked = open
      .map((t) => {
        const f = t.fields ?? {};
        const waits = Array.isArray(f.blocked_by) ? (f.blocked_by as Wait[]).filter((w) => w.open === true).map((w) => String(w.name ?? "")) : [];
        const pid = typeof f.project_id === "string" && f.project_id ? f.project_id : null;
        const file = fileById.get(fileOf.get(t.id) ?? "");
        const item: PlannedPrint = {
          task_id: t.id,
          title: t.title,
          project: pid ? { id: pid, name: projectName.get(pid) ?? "" } : null,
          status: typeof f.status === "string" ? f.status : null,
          priority: typeof f.priority === "string" ? f.priority : null,
          due_date: f.due_date ? String(f.due_date).slice(0, 10) : null,
          ready: f.ready !== false && waits.length === 0,
          waiting_on: waits,
          file: file ? { id: file.id, name: file.title } : null,
          estimated_sec: num(file?.fields?.estimated_sec),
          filament_g: num(file?.fields?.filament_g),
          material: typeof file?.fields?.material === "string" ? file.fields.material : null,
          pool: poolOf(t.id),
          position: place.get(t.id) ?? null,
          printers: printersOf(t.id),
        };
        return { ...item, order: Number(f.order_within ?? 0) };
      })
      .filter((r) => r.printers.length > 0)
      .sort((a, b) => byPlace(a, b) ?? rankPlanned(a, b))
      .map(({ order: _order, ...item }) => item);
    return {
      items: ranked,
      on: (connectionId, deviceId) => ranked.filter((p) => p.printers.some((x) => x.connection_id === connectionId && x.device_id === deviceId)),
    };
  } catch {
    return NONE;
  }
}

/** The owner's order for the planned prints: these tasks, first to last, ahead of the rest. Replaces the order before it. */
export async function setPlannedOrder(db: Kysely<DigifabDB>, taskIds: readonly string[]): Promise<void> {
  const ids = [...new Set(taskIds)];
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom("digifab_planned_order").execute();
    if (ids.length) await trx.insertInto("digifab_planned_order").values(ids.map((task_id, position) => ({ task_id, position }))).onConflict((oc) => oc.column("task_id").doUpdateSet((eb) => ({ position: eb.ref("excluded.position") }))).execute();
  });
}

export type QueueResult = { ok: true; job_id: string; task: string; file: string; printer: string } | { ok: false; error: string };

/** Turn a planned print into a queued job for one connected printer, with the task linked so finishing the print closes it.
 *  It only queues: nothing is sent to a machine, and a start still goes through the job's own send and the bed gate. */
export async function queuePlannedPrint(db: Kysely<DigifabDB>, orgId: string, viewer: EntityViewer, want: { task: string; printer?: string | null }): Promise<QueueResult> {
  const plan = await plannedPrints(db, orgId, viewer);
  const key = want.task.trim().toLowerCase();
  const hits = plan.items.filter((p) => p.task_id === want.task.trim() || p.title.toLowerCase() === key);
  if (hits.length > 1) return { ok: false, error: `More than one planned print is called "${want.task}". Use its id: ${hits.map((h) => `${h.title} ${h.task_id}`).join("; ")}.` };
  const item = hits[0];
  if (!item) return { ok: false, error: `"${want.task}" is not planned on a printer, or already has a job. Link the task to a printer or pool (prints-on) first.` };
  if (!item.file) return { ok: false, error: `${item.title} names no file to print. Link the task to a print file from the library (prints-file) first.` };
  if (!item.ready) return { ok: false, error: `${item.title} still waits on ${item.waiting_on.join(", ")}. Finish that first.` };
  const connected = new Set((await platform().devices.connections().list(orgId)).filter((c) => c.enabled).map((c) => c.id));
  let options = item.printers.filter((p) => connected.has(p.connection_id));
  if (want.printer?.trim()) {
    const w = want.printer.trim().toLowerCase();
    options = options.filter((p) => p.device_id === want.printer!.trim() || p.machine_id === want.printer!.trim() || p.name.toLowerCase() === w);
    if (!options.length) return { ok: false, error: `${item.title} is not planned on a connected printer called "${want.printer}".` };
  }
  if (!options.length) return { ok: false, error: `No printer ${item.title} is planned on is connected right now. Connect one, or link the task to a connected printer.` };
  if (options.length > 1) return { ok: false, error: `${item.title} could go on ${options.map((o) => o.name).join(", ")}. Say which printer.` };
  const target = options[0]!;
  const lib = await db.selectFrom("digifab_library").select(["name", "file_id"]).where("id", "=", item.file.id).executeTakeFirst();
  if (!lib) return { ok: false, error: `The file ${item.file.name} is no longer in the library.` };
  const job = await platform().activity.transaction(orgId, db, async (trx, log) => {
    const row = await trx
      .insertInto("digifab_jobs")
      .values({ connection_id: target.connection_id, target_device: target.device_id, file_ref: lib.name, file_id: lib.file_id, linked_task_id: item.task_id, linked_machine_id: target.machine_id })
      .returning(["id"])
      .executeTakeFirstOrThrow();
    await log({ orgId, userId: viewer.userId ?? null, action: "job_created", ref: { module: "digifab", entityType: "job", entityId: row.id }, diff: { name: lib.name } });
    return row;
  });
  return { ok: true, job_id: job.id, task: item.title, file: lib.name, printer: target.name };
}

export type OrderResult = { ok: true; order: string[]; before: string[] } | { ok: false; error: string };

/** Set the owner's order from task ids or titles, first to last. The one door for the page's drag and the assistant. */
export async function orderPlannedPrints(db: Kysely<DigifabDB>, orgId: string, viewer: EntityViewer, wanted: readonly string[]): Promise<OrderResult> {
  if (!wanted.length) return { ok: false, error: "Name the planned prints in the order you want them, first to last." };
  const plan = await plannedPrints(db, orgId, viewer);
  const ids: string[] = [];
  for (const name of wanted) {
    const key = name.trim().toLowerCase();
    const hits = plan.items.filter((p) => p.task_id === name.trim() || p.title.toLowerCase() === key);
    if (hits.length === 0) return { ok: false, error: `"${name}" is not a planned print. The planned prints are: ${plan.items.map((p) => p.title).join(", ") || "none"}.` };
    if (hits.length > 1) return { ok: false, error: `More than one planned print is called "${name}". Use its id: ${hits.map((h) => `${h.title} ${h.task_id}`).join("; ")}.` };
    ids.push(hits[0]!.task_id);
  }
  const before = (await db.selectFrom("digifab_planned_order").select("task_id").orderBy("position").execute()).map((r) => r.task_id);
  await setPlannedOrder(db, ids);
  return { ok: true, order: [...new Set(ids)], before };
}
