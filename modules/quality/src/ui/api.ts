// Thin fetch wrapper for the quality REST surface. Everything that decides
// something runs as an action (useInvoke in shared.tsx), not from here.

import { describeUnreadableBody, noteWorkspaceWrite, walkPages, workspaceFetch, type Edit } from "@cobblr/platform-web";
import type { Characteristic, Disposition, JudgedReading, Sampling } from "../rules.js";
import type { Pick } from "../pick.js";
import type { Summary } from "../summary.js";

export type { Pick, Summary };

export interface PlanRow {
  id: string;
  name: string;
  description: string | null;
  subject_kind: string | null;
  subject_id: string | null;
  subject_title: string | null;
  step: string | null;
  sampling: Sampling;
  characteristics: Characteristic[];
  active: boolean;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}
export interface InspectionRow {
  metadata: Record<string, unknown>;
  /** Where what it is about opens; only on the record itself. */
  subject_url?: string | null;
  id: string;
  name: string;
  plan_name: string;
  subject_kind: string;
  subject_id: string;
  subject_title: string;
  step: string | null;
  lot: string | null;
  lot_size: number | null;
  sample_size: number;
  characteristics: Characteristic[];
  results: JudgedReading[];
  failed_pieces: number;
  result: "pass" | "fail";
  ncr_id: string | null;
  reinspection: boolean;
  notes: string | null;
  inspected_by_name: string | null;
  created_at: string;
}
export interface HoldRow {
  metadata: Record<string, unknown>;
  /** Where what it is about opens; only on the record itself. */
  subject_url?: string | null;
  id: string;
  name: string;
  subject_kind: string;
  subject_id: string;
  subject_title: string;
  qty: number | null;
  lot: string | null;
  reason: string;
  status: "held" | "released";
  acts: string[];
  ncr_id: string | null;
  inspection_id: string | null;
  placed_by_name: string | null;
  released_by_name: string | null;
  released_at: string | null;
  release_note: string | null;
  created_at: string;
}
export interface NcrRow {
  metadata: Record<string, unknown>;
  subject_url?: string | null;
  id: string;
  name: string;
  title: string;
  description: string | null;
  source: "inspection" | "customer_return" | "manual";
  subject_kind: string | null;
  subject_id: string | null;
  subject_title: string | null;
  step: string | null;
  lot: string | null;
  qty: number | null;
  status: "open" | "dispositioned" | "closed";
  disposition: Disposition | null;
  disposition_words: string | null;
  disposition_note: string | null;
  job_no?: string | null;
  cause: string | null;
  corrective_action: string | null;
  opened_by_name: string | null;
  disposed_by_name: string | null;
  closed_by_name: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}
export interface NcrDetail extends NcrRow {
  holds: HoldRow[];
  inspections: InspectionRow[];
}
export interface SubjectView {
  subject: { kind: string; id: string; title: string; stock: boolean; certifiable: boolean };
  plans: PlanRow[];
  holds: HoldRow[];
  ncrs: NcrRow[];
  inspections: InspectionRow[];
}
export interface CertificateLineRow {
  item_id: string;
  description: string;
  qty: number;
  lots: string[];
  results: { inspection_id: string; number: string; plan: string; date: string; lot: string | null; summary: string[]; accepted_under: string | null }[];
}
export interface CertificateRow {
  metadata: Record<string, unknown>;
  id: string;
  name: string;
  order_id: string;
  order_title: string;
  customer: string | null;
  po_number: string | null;
  shipment: string | null;
  title: string;
  spec: string | null;
  statement: string;
  lines: CertificateLineRow[];
  signed_name: string;
  file_id: string | null;
  voided_at: string | null;
  void_reason: string | null;
  created_at: string;
}
export interface TemplateRow {
  metadata: Record<string, unknown>;
  id: string;
  name: string;
  title: string;
  customer: string | null;
  spec: string | null;
  statement: string;
  signer_title: string | null;
  show_results: boolean;
  needs_inspection: boolean;
  updated_at: string;
}
export type TemplateInput = Omit<TemplateRow, "id" | "updated_at" | "metadata">;
export interface CertificateDraftView {
  order: { id: string; title: string; customer: string | null; po_number: string | null; shipment: string | null };
  lines: CertificateLineRow[];
  templates: TemplateRow[];
  stopped: string | null;
}
export type PlanInput = Partial<Pick2<PlanRow, "description" | "subject_kind" | "subject_id" | "step" | "active">> & Pick2<PlanRow, "name" | "sampling" | "characteristics">;
/** The workspace's own fields on a record. */
export type Bag = { metadata?: Record<string, unknown> };
type Pick2<T, K extends keyof T> = { [P in K]: T[P] };

export class QualityApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class QualityApi {
  readonly slug: string;
  readonly getToken: () => string | null;
  constructor(slug: string, getToken: () => string | null) {
    this.slug = slug;
    this.getToken = getToken;
  }

  private req<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    return this.ask(method, `/modules/quality${path}`, body, extra);
  }

  private async ask<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const headers: Record<string, string> = { ...extra };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const token = this.getToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const url = `/api/v1/orgs/${this.slug}${path}`;
    const res = await workspaceFetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const wrote = method !== "GET";
    if (res.status === 204) {
      if (wrote) noteWorkspaceWrite(url, res);
      return undefined as T;
    }
    const raw = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new QualityApiError(res.status, "non_json", describeUnreadableBody(res.status, raw));
    }
    if (!res.ok) {
      const e = (parsed as { error?: { code?: string; message?: string } }).error;
      throw new QualityApiError(res.status, e?.code ?? "error", e?.message ?? `Request failed (${res.status})`);
    }
    if (wrote) noteWorkspaceWrite(url, res);
    return parsed as T;
  }

  private all<T extends { id: string }>(path: string, params: Record<string, string> = {}) {
    return walkPages<T>((offset, limit) => this.req("GET", `${path}?${new URLSearchParams({ ...params, limit: String(limit), offset: String(offset) })}`));
  }

  plans = () => this.all<PlanRow>("/plans");
  plan = (id: string) => this.req<PlanRow>("GET", `/plans/${id}`);
  createPlan = (p: PlanInput) => this.req<PlanRow>("POST", "/plans", p);
  updatePlan = (id: string, edit: Edit<Partial<PlanInput> & Bag>) => this.req<PlanRow>("PATCH", `/plans/${id}`, edit.body, edit.headers);
  deletePlan = (id: string) => this.req<void>("DELETE", `/plans/${id}`);
  inspections = () => this.all<InspectionRow>("/inspections");
  inspection = (id: string) => this.req<InspectionRow>("GET", `/inspections/${id}`);
  holds = (status: "held" | "released") => this.all<HoldRow>("/holds", { status });
  hold = (id: string) => this.req<HoldRow>("GET", `/holds/${id}`);
  ncrs = (status: "active" | "closed") => this.all<NcrRow>("/ncrs", { status });
  ncr = (id: string) => this.req<NcrDetail>("GET", `/ncrs/${id}`);
  updateNcr = (id: string, edit: Edit<Partial<{ [K in "title" | "description" | "cause" | "corrective_action"]: string | null }> & Bag>) => this.req<NcrRow>("PATCH", `/ncrs/${id}`, edit.body, edit.headers);
  updateInspection = (id: string, edit: Edit<Bag>) => this.req<void>("PATCH", `/inspections/${id}`, edit.body, edit.headers);
  updateHold = (id: string, edit: Edit<Bag>) => this.req<void>("PATCH", `/holds/${id}`, edit.body, edit.headers);
  updateCertificate = (id: string, edit: Edit<Bag>) => this.req<void>("PATCH", `/certificates/${id}`, edit.body, edit.headers);
  certificates = (orderId?: string) => this.all<CertificateRow>("/certificates", orderId ? { order_id: orderId } : {});
  certificate = (id: string) => this.req<CertificateRow>("GET", `/certificates/${id}`);
  certificateDraft = (orderId: string) => this.req<CertificateDraftView>("GET", `/certificates/draft/${orderId}`);
  templates = () => this.all<TemplateRow>("/certificate-templates");
  template = (id: string) => this.req<TemplateRow>("GET", `/certificate-templates/${id}`);
  createTemplate = (t: TemplateInput) => this.req<TemplateRow>("POST", "/certificate-templates", t);
  updateTemplate = (id: string, edit: Edit<Partial<TemplateInput> & Bag>) => this.req<TemplateRow>("PATCH", `/certificate-templates/${id}`, edit.body, edit.headers);
  deleteTemplate = (id: string) => this.req<void>("DELETE", `/certificate-templates/${id}`);

  async certificatePdf(id: string): Promise<Blob> {
    const token = this.getToken();
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/quality/certificates/${id}/pdf`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!res.ok) throw new QualityApiError(res.status, "pdf", "The PDF could not be made. Try again.");
    return res.blob();
  }

  /** The paper printers this workspace set up. Printing is opt-in and answers
   *  409 while it is off, so it is asked only where it is on. */
  async printers(): Promise<{ id: string; name: string }[]> {
    const modules = await this.ask<{ items: { name: string; enabled?: boolean }[] }>("GET", "/modules");
    if (!modules.items.some((m) => m.name === "core-print" && m.enabled === true)) return [];
    const { items } = await this.ask<{ items: { id: string; name: string; driver: string }[] }>("GET", "/modules/core-print/printers");
    // The others are label printers a browser drives.
    return items.filter((p) => p.driver === "cups" || p.driver === "mock");
  }

  async printCertificate(c: CertificateRow, printerId: string): Promise<void> {
    const bytes = new Uint8Array(await (await this.certificatePdf(c.id)).arrayBuffer());
    let raw = "";
    for (const b of bytes) raw += String.fromCharCode(b);
    await this.ask("POST", `/modules/core-print/printers/${printerId}/print`, { document_base64: btoa(raw), content_type: "application/pdf", filename: `${c.name}.pdf`, job_name: c.name });
  }

  subject = (kind: string, id: string) => this.req<SubjectView>("GET", `/subjects/${encodeURIComponent(kind)}/${id}`);
  pick = (what: "subject" | "gauge", q: string) => this.req<{ items: Pick[] }>("GET", `/pick?${new URLSearchParams({ for: what, q })}`);
  summary = (days: number) => this.req<Summary>("GET", `/summary?days=${days}`);
}
