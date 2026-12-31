// Fetch wrapper for the estimates routes, and the kernel's entity search for
// the customer and stock pickers (never another module's own routes: with Sales
// or Inventory off the pickers are empty and the names are typed).

import type { ResolvedEntity } from "@cobblr/platform-contract";
import { describeUnreadableBody, noteWorkspaceWrite, workspaceFetch, type Edit } from "@cobblr/platform-web";
import type { Comparison, JobPlan } from "../comparison.js";
import type { JobRun, JobStage, OwnPlan } from "../jobs.js";
export type { OwnPlan };
import type { QuantityPrice } from "../pricing.js";
import type { Charge, Material, Operation, Service } from "../schema.js";
import type { WorkCentreView } from "../work-centres.js";

export type { Charge, Comparison, Material, Operation, QuantityPrice, Service, WorkCentreView };
export type EstimateStatus = "draft" | "quoted" | "accepted" | "declined";
export type JobStatus = "open" | "closed" | "cancelled";

export interface EstimateFields {
  part_name: string;
  part_id: string | null;
  part_number: string | null;
  customer_part: boolean;
  description: string | null;
  customer_id: string | null;
  customer_name: string | null;
  customer_email: string | null;
  quantities: number[];
  operations: Operation[];
  materials: Material[];
  services: Service[];
  charges: Charge[];
  scrap_pct: number;
  markup_mode: "markup" | "margin";
  markup_pct: number;
  minimum_charge: number;
  valid_until: string | null;
  customer_po: string | null;
  notes: string | null;
}
export interface LastJob { id: string; number: string; qty: number; closed_at: string | null; estimated: number; actual: number; scrap: number }
export interface Estimate extends EstimateFields {
  id: string;
  number: string;
  version: number;
  status: EstimateStatus;
  superseded_by: string | null;
  currency: string;
  order_id: string | null;
  quoted_qty: number | null;
  accepted_qty: number | null;
  copied_from: { kind: "estimate" | "job"; id: string; label: string; learned?: string[] } | null;
  metadata: Record<string, unknown>;
  updated_at: string;
  prices: QuantityPrice[];
  missing: string[];
  versions: Array<{ id: string; version: number; status: EstimateStatus }>;
  job: { id: string; number: string; status: JobStatus } | null;
  last_job: LastJob | null;
}
export interface EstimateRow {
  id: string; number: string; version: number; status: EstimateStatus; customer_name: string | null; part_name: string; part_number: string | null;
  currency: string; valid_until: string | null; created_at: string; prices: Array<{ qty: number; unit_price: number; total: number }>; missing: number;
}
export interface JobRow {
  id: string; number: string; status: JobStatus; customer_name: string | null; customer_po: string | null; part_name: string; part_number: string | null;
  customer_part: boolean; qty: number; currency: string; build_id: string | null; order_id: string | null; estimate_id: string | null; due_date: string | null; closed_at: string | null;
  /** How far the work is; made or shipped work is still open here until somebody closes it. */
  stage?: JobStage | null;
}
export interface Job extends JobRow {
  plan: JobPlan; notes: string | null; metadata: Record<string, unknown>; comparison: Comparison; steps_done: number; steps: number; run: JobRun | null;
}
export type Routing = { ok: true } | { ok: false; code: string; message: string; module?: string };
export interface Paged<T> { items: T[]; total: number | null; complete: boolean }
export interface Option { id: string; title: string; subtitle?: string; fields: Record<string, unknown> }
type Rates = "labour_rate" | "machine_rate";
export type WorkCentreInput = Partial<Omit<WorkCentreView, "id" | "minutes_per_day" | Rates>> & Partial<Record<Rates, number | null>>;

export class EstimatesApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: { choices?: unknown }) { super(message); }
}

export interface DatedRate { id: string; effective_on: string; labour_rate: number; machine_rate: number; setup_rate: number | null }
export class EstimatesApi {
  async costRates(centre: string): Promise<{ hidden?: boolean; unavailable?: boolean; items?: DatedRate[] }> {
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/builds/cost-rates?${new URLSearchParams({ work_centre: centre })}`, { headers: this.headers() });
    if (res.status === 404) return { unavailable: true };
    const answer = await this.parse<{ ok: boolean; error?: string; data?: { hidden?: boolean; items?: DatedRate[] } }>(res);
    if (!answer.ok) throw new Error(answer.error ?? "Rates could not be read.");
    return answer.data ?? {};
  }

  constructor(readonly slug: string, readonly getToken: () => string | null) {}

  private headers(json = false): Record<string, string> {
    const token = this.getToken();
    return { ...(json ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  }
  private async parse<T>(res: Response): Promise<T> {
    if (res.status === 204) return undefined as T;
    const raw = await res.text();
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new EstimatesApiError(res.status, "non_json", describeUnreadableBody(res.status, raw)); }
    if (!res.ok) {
      const e = (parsed as { error?: { code?: string; message?: string; details?: { choices?: unknown } } }).error;
      throw new EstimatesApiError(res.status, e?.code ?? "error", e?.message ?? `Request failed (${res.status})`, e?.details);
    }
    return parsed as T;
  }
  private async req<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const url = `/api/v1/orgs/${this.slug}/modules/estimates${path}`;
    const res = await workspaceFetch(url, { method, headers: { ...this.headers(body !== undefined), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    const out = await this.parse<T>(res);
    if (method !== "GET") noteWorkspaceWrite(url, res);
    return out;
  }
  private page(f: { q?: string; status?: string; offset?: number }): string {
    const qs = new URLSearchParams({ limit: "50", offset: String(f.offset ?? 0) });
    if (f.q) qs.set("q", f.q);
    if (f.status) qs.set("status", f.status);
    return qs.toString();
  }

  listEstimates(f: { q?: string; status?: string; offset?: number }) { return this.req<Paged<EstimateRow>>("GET", `/estimates?${this.page(f)}`); }
  getEstimate(id: string) { return this.req<Estimate>("GET", `/estimates/${id}`); }
  createEstimate(body: Partial<EstimateFields>) { return this.req<Estimate>("POST", "/estimates", body); }
  updateEstimate(id: string, edit: Edit<Partial<EstimateFields> & { metadata?: Record<string, unknown> }>) { return this.req<Estimate>("PATCH", `/estimates/${id}`, edit.body, edit.headers); }
  deleteEstimate(id: string) { return this.req<void>("DELETE", `/estimates/${id}`); }
  newVersion(id: string) { return this.req<Estimate>("POST", `/estimates/${id}/versions`, {}); }
  copyEstimate(id: string) { return this.req<Estimate>("POST", `/estimates/${id}/copy`, {}); }
  estimateFromJob(jobId: string) { return this.req<Estimate>("POST", `/estimates/from-job/${jobId}`, {}); }
  quote(id: string, body: { quantity: number; tax_rate: number; customer_id?: string; new_customer?: boolean }) {
    return this.req<{ estimate: Estimate; order_id: string; order_number: string | null; quote_number: string | null; warning: string | null }>("POST", `/estimates/${id}/quote`, body);
  }
  accept(id: string, body: { quantity: number; customer_po?: string; due_date?: string | null }) { return this.req<{ job: JobRow; routing: Routing }>("POST", `/estimates/${id}/accept`, body); }
  decline(id: string) { return this.req<Estimate>("POST", `/estimates/${id}/decline`, {}); }

  listJobs(f: { q?: string; status?: string; offset?: number }) { return this.req<Paged<JobRow>>("GET", `/jobs?${this.page(f)}`); }
  getJob(id: string) { return this.req<Job>("GET", `/jobs/${id}`); }
  createJob(body: { estimate_id?: string; part_name?: string; part_id?: string | null; part_number?: string | null; customer_part?: boolean; customer_id?: string | null; customer_name?: string | null; customer_po?: string | null; qty?: number; due_date?: string | null }) {
    return this.req<JobRow & { routing: Routing }>("POST", "/jobs", body);
  }
  updateJob(id: string, edit: Edit<{ customer_po?: string | null; due_date?: string | null; notes?: string | null; metadata?: Record<string, unknown> }>) { return this.req<JobRow>("PATCH", `/jobs/${id}`, edit.body, edit.headers); }
  deleteJob(id: string) { return this.req<void>("DELETE", `/jobs/${id}`); }
  planJob(id: string) { return this.req<JobRow>("POST", `/jobs/${id}/plan`, {}); }
  closeJob(id: string, materials: Array<{ id: string; quantity: number }>) { return this.req<JobRow>("POST", `/jobs/${id}/close`, { materials }); }
  reopenJob(id: string) { return this.req<JobRow>("POST", `/jobs/${id}/reopen`, {}); }
  cancelJob(id: string) { return this.req<JobRow>("POST", `/jobs/${id}/cancel`, {}); }

  listWorkCentres() { return this.req<Paged<WorkCentreView>>("GET", "/work-centres?limit=500"); }
  getWorkCentre(id: string) { return this.req<WorkCentreView>("GET", `/work-centres/${id}`); }
  createWorkCentre(body: WorkCentreInput) { return this.req<WorkCentreView>("POST", "/work-centres", body); }
  updateWorkCentre(id: string, edit: Edit<WorkCentreInput>) { return this.req<WorkCentreView>("PATCH", `/work-centres/${id}`, edit.body, edit.headers); }
  deleteWorkCentre(id: string) { return this.req<void>("DELETE", `/work-centres/${id}`); }

  /** Records of another app, by name. Its app being off is no records, not an error. */
  async find(kind: "sales:customer" | "inventory:part", q: string): Promise<Option[]> {
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/entities/${kind}?limit=20&q=${encodeURIComponent(q)}`, { headers: this.headers() });
    // 404-is: a-state: the kind is not offered here, so there is nothing to pick from.
    if (res.status === 404) return [];
    const data = await this.parse<{ items: ResolvedEntity[] }>(res);
    return data.items.map((i) => ({ id: i.id, title: i.title, subtitle: i.subtitle, fields: i.fields ?? {} }));
  }
}
