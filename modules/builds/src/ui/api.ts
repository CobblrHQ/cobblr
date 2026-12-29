// Thin fetch wrapper for the builds REST surface + a generic part lookup.
// Builds routes mount at /api/v1/orgs/:slug/modules/builds/...
// Components reference inventory parts, which builds reads through the kernel's
// generic entity endpoint (/orgs/:slug/entities/inventory:part) — the platform
// seam, never an inventory import. Works standalone; the picker is just empty
// when inventory isn't enabled.

import type { ResolvedEntity } from "@cobblr/platform-contract";
import { describeUnreadableBody, noteWorkspaceWrite, uploadJson, workspaceFetch, type Edit } from "@cobblr/platform-web";

import type { FloorQueue, Job, JobEvent, JobOperation, QueueRow, ReadyToRelease, Reported } from "../jobs.js";
import type { JobStop } from "../on-hold.js";
import type { FloorPolicy } from "../job-flow.js";
import type { OwnPlan } from "../own-plan.js";
export type { OwnPlan };
export type { FloorPolicy, FloorQueue, Job, JobOperation, JobStop, QueueRow, ReadyToRelease };
export interface FloorWorker { id: string; worker_session?: string; name: string; crew: string | null; /** Null while they are not on the clock. */ clocked_in_at?: string | null }

export interface BuildSummary {
  id: string;
  name: string;
  description: string | null;
  output_part_id: string | null;
  output_qty: string;
  notes: string | null;
  /** A bundle's custom fields on the build, by field name. */
  metadata?: Record<string, unknown>;
  /** The revision of the part this is the recipe of, for a part under revision control. */
  rev?: string | null;
  rev_status?: RevisionStatus | null;
  created_at: string;
}

export type RevisionStatus = "draft" | "in_review" | "approved" | "released" | "obsolete";
export type ChangeStatus = "requested" | "in_work" | "in_review" | "approved" | "released" | "declined";
export interface RecipeRef {
  id: string;
  name: string;
}
export interface ItemRevision {
  id: string;
  part_id: string;
  part_name: string;
  rev: string;
  status: RevisionStatus;
  effective_date: string | null;
  notes: string | null;
  links: Array<{ label: string; url: string }>;
  change_id: string | null;
  released_at: string | null;
  metadata?: Record<string, unknown>;
}
export interface ItemRevisionView extends ItemRevision {
  part_url: string | null;
  recipes: RecipeRef[];
  change: { id: string; name: string } | null;
}
export interface ChangeSummary {
  id: string;
  number: number;
  name: string;
  title: string;
  reason: string | null;
  status: ChangeStatus;
  effective_date: string | null;
  open_jobs: "finish" | "move";
  stock_note: string | null;
  decision_note: string | null;
  submitted_at: string | null;
  released_at: string | null;
  created_at: string;
  requested_by_name: string | null;
  accepted_by_name: string | null;
  submitted_by_name: string | null;
  approved_by_name: string | null;
  metadata?: Record<string, unknown>;
}
export interface ChangePart {
  part_id: string;
  part_name: string;
  part_url: string | null;
  on_hand: number | null;
  from: { id: string; rev: string; recipes: RecipeRef[] } | null;
  to: (ItemRevision & { recipes: RecipeRef[] }) | null;
  open_jobs: number;
  movable_jobs: number;
}
export interface ChangeView extends ChangeSummary {
  asked_name: string | null;
  parts: ChangePart[];
  today: string;
}
export interface PartRevisions {
  revisions: Array<ItemRevision & { recipes: RecipeRef[] }>;
  changes: Array<Pick<ChangeSummary, "id" | "name" | "status" | "effective_date">>;
}

// A first-level component line: either a leaf inventory part or a sub-assembly.
export interface ComponentRow {
  id: string;
  build_id: string;
  kind: "part" | "subassembly";
  part_id: string | null;
  sub_assembly_build_id: string | null;
  quantity: string;
  optional: boolean;
  notes: string | null;
  name: string;
  per_build: number;
  // part lines only
  available?: number;
  max_from_this?: number;
  // sub-assembly lines only — how many of the sub-assembly are buildable now
  sub_max_buildable?: number;
  /** Take the sub-assembly's stock first (true), or always make it. */
  use_stock?: boolean;
  /** A part line: back to stock when a print is scrapped after it ran (true), or used up (#8758). */
  recoverable?: boolean;
  /** For plan_qty builds: how many come off the shelf, how many are made. */
  from_stock?: number;
  to_make?: number;
}

export interface OperationRow {
  id: string;
  build_id: string;
  seq: number;
  name: string;
  description: string | null;
  status: "todo" | "doing" | "done" | "skipped";
  est_minutes: string | null;
  setup_minutes?: string | null;
  work_centre?: string | null;
  required_skill?: string | null;
  resource_module: string | null;
  resource_type: string | null;
  resource_id: string | null;
  notes: string | null;
  // Shop-floor execution rollup (rung 6) — attached by the detail endpoint.
  rollup?: OpRollup;
}

/** What a person types on a job. */
export type JobWords = Pick<Job, "customer" | "customer_po" | "due_date" | "spec" | "notes">;
export type JobFields = { metadata: Record<string, unknown> };

/** Where a step is done, what it takes to set up and who may do it. */
export interface StepFloor { setup_minutes: number | null; work_centre: string | null; required_skill: string | null }

export interface OpRollup {
  actual_minutes: number;
  time_by_kind: { labor: number; machine: number; setup: number };
  good_qty: number;
  scrap_qty: number;
  rework_qty: number;
  yield_pct: number | null;
}

export interface Buildable {
  max_buildable: number;
  limiting: Array<{ part_id: string; name: string; available: number; per_build: number }>;
  /** Every leaf component with its stock, sub-assemblies exploded. */
  components?: Array<{ part_id: string; name: string; available: number; per_build: number; optional: boolean }>;
}

export interface BuildDetail {
  build: BuildSummary;
  /** The revision this recipe belongs to; null for a part nobody controls. */
  item_revision?: ItemRevision | null;
  components: ComponentRow[];
  buildable: Buildable;
  operations: OperationRow[];
  /** The quantity the sub-assembly lines and `shortage` were planned for. */
  plan_qty?: number;
  /** What is short to make plan_qty, after stocked sub-assemblies are taken; null when nothing is. */
  shortage?: string | null;
  /** "Controller board: 2 from stock, 1 to make", per sub-assembly. */
  plan?: string[];
  /** Made with itself through these builds: none can be built, and the
   *  sentence says which line to take out (#4115). */
  loop?: { builds: string[]; sentence: string };
  /** Everything counted for this build: hand logs and judged prints. */
  quality?: { good_qty: number; scrap_qty: number; yield_pct: number | null };
  /** The part a Build press adds to stock, or null: it adds nothing. */
  output?: { part_id: string; name: string | null; qty: number | null } | null;
}

export interface BuildRunResult {
  run: { id: string; qty_built: string; built_at: string };
  buildable: Buildable;
  /** The way back, as the build action hands it: run to take the build back. */
  undo?: { action_id: string; args?: Record<string, unknown>; entity_kind?: string; entity_id?: string };
  /** Why what this run made did not reach stock, when it did not. */
  output_not_added?: string;
}

// Genealogy / traceability (rung 8)
export interface RunSummary {
  id: string;
  qty_built: string;
  built_at: string;
  serial_code: string | null;
  item_rev?: string | null;
}
/** A record named by the platform's record namer: its title and where it opens. */
export interface RecordSubject {
  href: string;
  title: string;
  kind: string | null;
  id: string;
}
export interface GenealogyInput {
  part_id: string;
  lot_code: string | null;
  quantity: number;
  source?: GenealogyNode;
  /** The record it was drawn from; null when it is gone or hidden. */
  subject?: RecordSubject | null;
}
export interface GenealogyNode {
  run_id: string;
  output: { part_id: string | null; serial_code: string | null; quantity: number; subject?: RecordSubject | null } | null;
  inputs: GenealogyInput[];
}
export interface TraceResult {
  code: string;
  produced: Array<{ run_id: string; build_name: string; quantity: string; built_at: string }>;
  consumed: Array<{ run_id: string; build_name: string; part_id: string; quantity: string; built_at: string }>;
}

// Scheduling (rung 7)
export interface ScheduledItem {
  id: string;
  /** Released to the floor: the schedule links to the job. */
  job_no?: string | null;
  assembly_state?: string | null;
  build_id: string;
  build_name: string;
  /** The revision the job is made to, and whether another has replaced it. */
  item_rev?: string | null;
  rev_replaced?: boolean;
  qty: number;
  due_date: string | null;
  priority: number;
  resource_label: string | null;
  est_minutes_total: number;
  projected_start: string;
  projected_finish: string;
  late: boolean;
  /** Made for this work order so far: good and scrap since it was planned. */
  good_qty?: number;
  scrap_qty?: number;
  /** Whom this work order is for (a sales order), in its own words. */
  for_title?: string | null;
  for_url?: string | null;
}
export interface ScheduleLane {
  resource_label: string;
  items: ScheduledItem[];
  total_minutes: number;
  late_count: number;
}
export interface ScheduleResult {
  now: string;
  lanes: ScheduleLane[];
}

export interface PartOption {
  id: string;
  title: string;
  subtitle?: string;
  /** The collection a stocked record is kept in, as the workspace names it. */
  collection?: string;
  /** The unit its count is kept in ("each", "m"): how much a recipe may ask for. */
  unit?: string | null;
}

/** A person's stop on a job, as the stop routes answer (api/stops.ts). */
/** A stop a person put on a job, as its own panel shows it. JobStop above is any stop, a hold included, as a list says it. */
export type PersonStop = import("../stops.js").Stop;

export class BuildsApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export class BuildsApi {
  inspectionResources(orderId: string, ordinal?: number) { return this.req<Awaited<ReturnType<typeof import("../api/inspection.js").inspectionResources>>>("GET", `/assembly-orders/${orderId}/inspection-resources${ordinal ? `?ordinal=${ordinal}` : ""}`); }
  async listInspections(q: string, offset: number) {
    const params = new URLSearchParams({ q, offset: String(offset), limit: "50" });
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/entities/builds:inspection?${params}`, { headers: this.headers() });
    return this.parse<{ items: ResolvedEntity[] }>(res);
  }
  inspection(id: string) { return this.req<Awaited<ReturnType<typeof import("../api/inspection.js").inspectionView>>>("GET", `/assembly-inspections/${id}`); }
  assemblyRecall(code: string) { return this.req<Awaited<ReturnType<typeof import("../api/inspection.js").assemblyRecall>>>("GET", `/assembly-recall?code=${encodeURIComponent(code)}`); }
  reflowResources(orderId: string) {
    return this.req<import("../api/reflow.js").ReflowResources>("GET", `/assembly-orders/${orderId}/reflow-resources`);
  }
  placementResources() { return this.req<Awaited<ReturnType<typeof import("../api/placement.js").placementResources>>>("GET", "/placement-resources"); }
  placementProgram(id: string) { return this.req<Awaited<ReturnType<typeof import("../api/placement.js").placementProgram>>>("GET", `/assembly-orders/${id}/program`); }
  async authorizeMachineStation(machineKind: string, machineId: string, purpose: "placement" | "reflow" | "inspection") {
    const response = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/digifab/stations/machines`, { method: "POST", headers: this.headers(true), body: JSON.stringify({ machine_kind: machineKind, machine_id: machineId, purpose }) });
    const result = await this.parse<{ id: string; label: string; token: string }>(response);
    noteWorkspaceWrite(`/api/v1/orgs/${this.slug}/modules/digifab/stations`, response);
    return result;
  }
  async revokeMachineStation(id: string) {
    const response = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/digifab/stations/${id}`, { method: "DELETE", headers: this.headers() });
    const result = await this.parse<{ ok: boolean }>(response);
    noteWorkspaceWrite(`/api/v1/orgs/${this.slug}/modules/digifab/stations`, response);
    return result;
  }
  jobStop(id: string) { return this.req<{ stopped: PersonStop | null; history: PersonStop[] }>("GET", `/builds/${id}/stop`); }
  stopJob(id: string, body: { why: string; until?: string | null; who_may_lift?: "anyone" | "admin" | "stopper" }) { return this.req<PersonStop>("POST", `/builds/${id}/stop`, body); }
  liftJobStop(id: string, note?: string, stop_id?: string) { return this.req<PersonStop>("POST", `/builds/${id}/stop/lift`, { note, stop_id }); }
  assemblyOrders(id: string) { return this.req<{ items: Array<{ id: string; qty: string; assembly: import("../api/assembly-orders.js").AssemblyOrder }> }>("GET", `/assembly-orders?${new URLSearchParams({ build_id: id })}`); }
  assemblyOrder(id: string) { return this.req<import("../api/assembly-orders.js").AssemblyOrderView>("GET", `/assembly-orders/${id}`); }
  constructor(private readonly slug: string, private readonly getToken: () => string | null) {}

  /** The signed-in token, for keeping a half-typed form under its owner. */
  token(): string | null {
    return this.getToken();
  }

  private headers(json = false): Record<string, string> {
    const h: Record<string, string> = {};
    if (json) h["Content-Type"] = "application/json";
    const token = this.getToken();
    if (token) h["Authorization"] = `Bearer ${token}`;
    return h;
  }

  private async parse<T>(res: Response): Promise<T> {
    if (res.status === 204) return undefined as T;
    let parsed: unknown;
    // TEXT first: res.json() CONSUMES the body, so once it throws the one
    // thing that says what went wrong is gone. See describeUnreadableBody.
    const raw = await res.text();
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BuildsApiError(res.status, "non_json", describeUnreadableBody(res.status, raw));
    }
    if (!res.ok) {
      const e = (parsed as { error?: { code?: string; message?: string } }).error;
      throw new BuildsApiError(res.status, e?.code ?? "error", e?.message ?? `Request failed (${res.status})`);
    }
    return parsed as T;
  }

  private async req<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    const url = `/api/v1/orgs/${this.slug}/modules/builds${path}`;
    const res = await workspaceFetch(url, {
      method,
      headers: { ...this.headers(body !== undefined), ...(extra ?? {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const out = await this.parse<T>(res);
    if (method.toUpperCase() !== "GET") noteWorkspaceWrite(url, res);
    return out;
  }

  boardProject(projectId: string, kind: string) {
    return this.req<{ enabled: boolean; revisions: Array<{ id: string; revision: string; name: string }> }>("GET", `/board-project?${new URLSearchParams({ project_id: projectId, project_kind: kind })}`);
  }

  boardRevision(id: string) {
    return this.req<{ files: Array<{ fileId: string; filename: string; role: string | null }> }>("GET", `/board-revisions/${id}`);
  }

  uploadBoardFile(file: File) {
    const form = new FormData();
    form.append("file", file);
    return uploadJson<{ id: string }>(`/api/v1/orgs/${this.slug}/modules/core-files/files`, form, { token: this.getToken(), file });
  }

  changes(o: { status?: "open"; q?: string; offset?: number }) {
    const params = new URLSearchParams({ limit: "50", offset: String(o.offset ?? 0), ...(o.status ? { status: o.status } : {}), ...(o.q ? { q: o.q } : {}) });
    return this.req<{ items: Array<ChangeSummary & { parts: string[] }>; total: number | null; complete: boolean }>("GET", `/changes?${params}`);
  }
  change(id: string) {
    return this.req<ChangeView>("GET", `/changes/${id}`);
  }
  updateChange(id: string, edit: Edit<Partial<Pick<ChangeSummary, "title" | "reason" | "effective_date" | "open_jobs" | "stock_note">> & { metadata?: Record<string, unknown> }>) {
    return this.req<ChangeSummary>("PATCH", `/changes/${id}`, edit.body, edit.headers);
  }
  itemRevision(id: string) {
    return this.req<ItemRevisionView>("GET", `/item-revisions/${id}`);
  }
  updateItemRevision(id: string, edit: Edit<Partial<Pick<ItemRevision, "rev" | "notes" | "links">> & { metadata?: Record<string, unknown> }>) {
    return this.req<ItemRevision>("PATCH", `/item-revisions/${id}`, edit.body, edit.headers);
  }
  partRevisions(partId: string) {
    return this.req<PartRevisions>("GET", `/parts/${partId}/revisions`);
  }

  listBuilds() {
    return this.req<{ items: BuildSummary[] }>("GET", "/builds");
  }
  getBuild(id: string, qty = 1) {
    return this.req<BuildDetail>("GET", `/builds/${id}?qty=${qty}`);
  }
  setComponentUseStock(buildId: string, componentId: string, use_stock: boolean) {
    return this.req<ComponentRow>("PATCH", `/builds/${buildId}/components/${componentId}`, { use_stock });
  }
  createBuild(body: { name: string; description?: string | null; output_part_id?: string | null; output_part_name?: string; notes?: string | null }) {
    return this.req<BuildSummary>("POST", "/builds", body);
  }
  /** `edit` from editOf: only what changed, and what it was when the form opened (#7925). */
  updateBuild(id: string, edit: Edit<{ name: string; description: string | null; output_part_id: string | null; output_part_name: string; output_qty: number; notes: string | null; metadata: Record<string, unknown> }>) {
    return this.req<BuildSummary>("PATCH", `/builds/${id}`, edit.body, edit.headers);
  }
  deleteBuild(id: string) {
    return this.req<void>("DELETE", `/builds/${id}`);
  }
  addComponent(buildId: string, body: { part_id: string; quantity: number; optional?: boolean; notes?: string | null }) {
    return this.req<ComponentRow>("POST", `/builds/${buildId}/components`, body);
  }
  addSubAssembly(buildId: string, body: { sub_assembly_build_id: string; quantity: number; optional?: boolean }) {
    return this.req<ComponentRow>("POST", `/builds/${buildId}/components`, body);
  }
  build(buildId: string, qty: number, output_serial?: string) {
    return this.req<BuildRunResult>("POST", `/builds/${buildId}/build`, { qty, output_serial: output_serial || null });
  }

  // ─── genealogy / traceability (rung 8) ───
  listRuns(buildId: string) {
    return this.req<{ items: RunSummary[] }>("GET", `/builds/${buildId}/runs`);
  }
  getGenealogy(runId: string) {
    return this.req<{ tree: GenealogyNode; lineage: string[] }>("GET", `/runs/${runId}/genealogy`);
  }
  trace(code: string) {
    return this.req<TraceResult>("GET", `/trace?code=${encodeURIComponent(code)}`);
  }

  // ─── scheduling (rung 7) ───
  getSchedule() {
    return this.req<ScheduleResult>("GET", `/schedule`);
  }
  addPlanned(body: { build_id: string; qty?: number; due_date?: string | null; priority?: number; resource_label?: string | null }) {
    return this.req<unknown>("POST", `/planned`, body);
  }
  updatePlanned(pid: string, body: Partial<{ qty: number; due_date: string | null; priority: number; resource_label: string | null; status: "planned" | "done" | "cancelled" }>) {
    return this.req<unknown>("PATCH", `/planned/${pid}`, body);
  }
  removePlanned(pid: string) {
    return this.req<void>("DELETE", `/planned/${pid}`);
  }

  // ─── operations (routing) ───
  addOperation(buildId: string, body: { name: string; est_minutes?: number | null }) {
    return this.req<OperationRow>("POST", `/builds/${buildId}/operations`, body);
  }
  updateOperation(buildId: string, opId: string, body: Partial<{ name: string; status: OperationRow["status"]; seq: number; est_minutes: number | null } & StepFloor>) {
    return this.req<OperationRow>("PATCH", `/builds/${buildId}/operations/${opId}`, body);
  }
  removeOperation(buildId: string, opId: string) {
    return this.req<void>("DELETE", `/builds/${buildId}/operations/${opId}`);
  }

  // ─── jobs on the floor ───
  listJobs(f: { status?: "open" | "closed" | "all"; q?: string; offset?: number }) {
    return this.req<{ items: Job[]; total: number | null; complete: boolean; ready_to_release?: ReadyToRelease[] }>("GET", `/jobs?${new URLSearchParams({ status: f.status ?? "open", q: f.q ?? "", offset: String(f.offset ?? 0), limit: "50" })}`);
  }
  async jobCost(id: string): Promise<({ hidden?: false } & NonNullable<Awaited<ReturnType<typeof import("../job-cost.js").jobCostState>>>) | { hidden: true } | null> {
    const r = await this.req<{ ok: boolean; error?: string; data?: NonNullable<Awaited<ReturnType<typeof import("../job-cost.js").jobCostState>>> | { hidden: true } }>("GET", `/jobs/${id}/cost`);
    if (!r.ok) throw new Error(r.error ?? "Job cost could not be read.");
    return r.data ?? null;
  }
  job(id: string) { return this.req<Job>("GET", `/jobs/${id}`); }
  jobHistory(id: string) { return this.req<{ items: Array<Omit<JobEvent, "at"> & { at: string }> }>("GET", `/jobs/${id}/history`); }
  createJob(body: Record<string, unknown>) { return this.req<{ job: Job; created: boolean }>("POST", "/jobs", body); }
  editJob(id: string, edit: Edit<JobWords | JobFields>) { return this.req<Job>("PATCH", `/jobs/${id}`, edit.body, edit.headers); }
  releasePlan(plannedId: string) { return this.req<Job>("POST", `/planned/${plannedId}/release`, {}); }
  startOperation(job: string, op: string, body: { worker_id?: string; worker_session?: string; kind?: "labor" | "setup" }) { return this.req<Job>("POST", `/jobs/${job}/operations/${op}/start`, body); }
  pauseOperation(job: string, op: string, body: { worker_id?: string; worker_session?: string; reason?: string }) { return this.req<Job>("POST", `/jobs/${job}/operations/${op}/pause`, body); }
  reportOperation(job: string, op: string, body: { worker_id?: string; worker_session?: string; good: number; scrap: number; rework: number; reason?: string; request_key: string }) { return this.req<Reported>("POST", `/jobs/${job}/operations/${op}/report`, body); }
  changeOperation(job: string, op: string, body: { worker_id?: string; worker_session?: string; change: "block" | "unblock" | "skip" | "reopen"; reason?: string }) { return this.req<Job>("POST", `/jobs/${job}/operations/${op}/change`, body); }
  splitJob(job: string, body: { worker_id?: string; worker_session?: string; operation: string; qty: number; reason?: string; back_to?: string; rework_step?: string }) { return this.req<{ job: Job; portion: Job }>("POST", `/jobs/${job}/split`, body); }
  closeJobShort(job: string, body: { worker_id?: string; worker_session?: string; reason: string }) { return this.req<Job>("POST", `/jobs/${job}/close-short`, body); }
  floorQueue(f: { work_centre?: string; waiting?: boolean; worker_id?: string; mine?: boolean; worker_session?: string } = {}) {
    return this.req<FloorQueue>("GET", `/floor/queue?${new URLSearchParams({ ...(f.work_centre ? { work_centre: f.work_centre } : {}), ...(f.waiting ? { waiting: "1" } : {}), ...(f.worker_id ? { worker_id: f.worker_id } : {}), ...(f.mine ? { mine: "1" } : {}) })}`, undefined, f.worker_session ? { "X-Worker-Session": f.worker_session } : undefined);
  }
  floorRules() { return this.req<FloorPolicy & { workers: boolean }>("GET", "/floor/rules"); }
  saveFloorRules(body: Partial<FloorPolicy>) { return this.req<FloorPolicy>("PATCH", "/floor/rules", body); }
  printTraveler(job: string) { return this.req<{ job_no: string; printer: string; ready: boolean }>("POST", `/jobs/${job}/traveler/print`, {}); }
  async traveler(job: string): Promise<Blob> {
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/builds/jobs/${job}/traveler.pdf`, { headers: this.headers() });
    return res.ok ? res.blob() : this.parse<Blob>(res);
  }
  /** Who is standing here, from a badge, or an employee number and PIN. */
  async identify(body: { badge?: string; employee_no?: string; pin?: string }): Promise<FloorWorker> {
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/workforce/identify`, { method: "POST", headers: this.headers(true), body: JSON.stringify(body) });
    return (await this.parse<{ data: { worker: FloorWorker } }>(res)).data.worker;
  }

  /** On or off the clock, for the worker signed in at this screen. */
  async clock(way: "in" | "out", worker_id: string, worker_session?: string): Promise<{ summary?: string }> {
    const url = `/api/v1/orgs/${this.slug}/modules/workforce/clock-${way}`;
    const res = await workspaceFetch(url, { method: "POST", headers: this.headers(true), body: JSON.stringify({ worker_id, worker_session, source: "station" }) });
    const out = await this.parse<{ summary?: string }>(res);
    noteWorkspaceWrite(url, res);
    return out;
  }

  // ─── shop-floor execution log (rung 6) ───
  logTime(buildId: string, opId: string, body: { kind?: "labor" | "machine" | "setup"; minutes: number; notes?: string | null }) {
    return this.req<unknown>("POST", `/builds/${buildId}/operations/${opId}/time`, body);
  }
  logQuantity(buildId: string, opId: string, body: { kind: "good" | "scrap" | "rework"; quantity: number; reason?: string | null }) {
    return this.req<unknown>("POST", `/builds/${buildId}/operations/${opId}/quantities`, body);
  }

  /** Stock in every collection the workspace keeps it in, for the component picker (#5892). */
  async searchParts(q: string): Promise<PartOption[]> {
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/builds/stock?q=${encodeURIComponent(q)}`, { headers: this.headers() });
    const data = await this.parse<{ items: Array<{ id: string; title: string; subtitle?: string; collection: string; unit?: string | null }> }>(res);
    return data.items.map((i) => ({ id: i.id, title: i.title, subtitle: i.subtitle, collection: i.collection, unit: i.unit ?? null }));
  }
  /** Generic kernel entity search — builds, for the sub-assembly picker. */
  async searchBuilds(q: string): Promise<PartOption[]> {
    return this.searchEntities("builds:build", q);
  }
  private async searchEntities(kind: string, q: string): Promise<PartOption[]> {
    const url = `/api/v1/orgs/${this.slug}/entities/${kind}?limit=20${q ? `&q=${encodeURIComponent(q)}` : ""}`;
    const res = await workspaceFetch(url, { headers: this.headers() });
    const data = await this.parse<{ items: Array<{ id: string; title: string; subtitle?: string }> }>(res);
    return data.items.map((i) => ({ id: i.id, title: i.title, subtitle: i.subtitle }));
  }
}
