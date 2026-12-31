// Thin fetch wrapper for the customer-material routes, mounted at
// /api/v1/orgs/:slug/modules/customer-material/.

import { describeUnreadableBody, noteWorkspaceWrite, workspaceFetch, type Edit } from "@cobblr/platform-web";
import type { Counts } from "../counts.js";

export interface ReceiptRow {
  id: string; receipt_number: string; customer_name: string; customer_kind: string | null; customer_id: string | null;
  customer_po: string | null; packing_slip: string | null; received_on: string; condition: "good" | "damaged" | "mixed"; notes: string | null;
  metadata: Record<string, unknown>; created_at: string;
  qty_here: string; qty_received: string; qty_processed: string; qty_lost: string; qty_consumed?: string; line_count: string;
}
export interface ReceiptLine {
  id: string; part_number: string | null; description: string; unit: string;
  qty_expected: string | null; qty_damaged: string; damage_note: string | null; location_id: string | null; stock_part_id: string | null;
  service: string | null; unit_price?: string | null; price_basis?: "piece" | "lot";
  job_kind: string | null; job_id: string | null; job_label: string | null; operation: string | null;
  job: { kind: string; id: string; title: string; href: string | null } | null; at_operation: string | null;
  counts: Counts;
}
export interface Move { id: string; line_id: string; kind: "processed" | "scrapped" | "short" | "returned" | "consumed"; qty: string; reason: string | null; operation: string | null; return_id: string | null; at: string }
export interface Shipment { id: string; return_number: string; carrier: string | null; tracking_number: string | null; returned_on: string }
export interface Receipt extends Omit<ReceiptRow, "qty_here" | "qty_received" | "qty_processed" | "qty_lost" | "line_count"> {
  lines: ReceiptLine[]; moves: Move[]; returns: Shipment[];
  invoices?: Array<{ id: string; sales_order_id: string | null; created_at: string }>;
}
export type ReceiptEdit = { customer_po: string | null; packing_slip: string | null; received_on: string; notes: string | null; metadata: Record<string, unknown> };
export type LineEdit = Partial<{ service: string | null; unit_price?: number | null; price_basis?: "piece" | "lot"; operation: string | null; job_kind: string | null; job_id: string | null; job_label: string | null }>;
export interface FloorLine {
  line_id: string; receipt_id: string; receipt_number: string; customer_po: string | null; received_on: string;
  part_number: string | null; description: string; unit: string; here: number; to_do: number; ready: number; consumed?: number;
  operation: string | null; job: ReceiptLine["job"]; place: string | null;
}
export interface Floor { customers: Array<{ customer: string; pieces: number; lines: FloorLine[] }> }
export interface Picked { kind: string; id: string; name: string }
export interface JobOption { kind: string; id: string; title: string; subtitle: string | null }
export interface NewLine {
  part_number: string | null; description: string; qty_expected: number | null; qty_received: number; qty_damaged: number; damage_note: string | null;
  location_id: string | null; service: string | null; unit_price?: number | null; price_basis?: "piece" | "lot";
}
export interface NewReceipt { customer: { kind?: string; id?: string; name: string }; customer_po: string | null; packing_slip: string | null; notes: string | null; lines: NewLine[] }
export interface WorkReport { line_id: string; processed?: number; scrapped?: number; short?: number; reason?: string | null; operation?: string | null; key: string }

interface Said { code?: string; message?: string; details?: { choices?: unknown } }
export class CustomerMaterialApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: { choices?: unknown }) { super(message); }
}

export class CustomerMaterialApi {
  constructor(private readonly slug: string, readonly getToken: () => string | null) {}

  private async send(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<Response> {
    const headers: Record<string, string> = { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...extra };
    const token = this.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const url = `/api/v1/orgs/${this.slug}/modules/customer-material${path}`;
    const res = await workspaceFetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) {
      const raw = await res.text();
      let e: Said | undefined;
      try { e = (JSON.parse(raw) as { error?: Said }).error; }
      catch { throw new CustomerMaterialApiError(res.status, "non_json", describeUnreadableBody(res.status, raw)); }
      throw new CustomerMaterialApiError(res.status, e?.code ?? "error", e?.message ?? `Request failed (${res.status})`, e?.details);
    }
    if (method !== "GET") noteWorkspaceWrite(url, res);
    return res;
  }
  private async req<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    const res = await this.send(method, path, body, extra);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  receipts(f: { q?: string; here?: boolean; offset: number; limit: number }) {
    const qs = new URLSearchParams({ offset: String(f.offset), limit: String(f.limit) });
    if (f.q) qs.set("q", f.q);
    if (f.here !== undefined) qs.set("here", String(f.here));
    return this.req<{ items: ReceiptRow[]; total: number; complete: boolean }>("GET", `/receipts?${qs}`);
  }
  floor() { return this.req<Floor>("GET", "/floor"); }
  customers(q: string) { return this.req<{ items: Picked[] }>("GET", `/customers?${new URLSearchParams({ q })}`); }
  jobs(q: string) { return this.req<{ items: JobOption[] }>("GET", `/jobs?${new URLSearchParams({ q })}`); }
  receipt(id: string) { return this.req<Receipt>("GET", `/receipts/${id}`); }
  receive(input: NewReceipt) { return this.req<Receipt>("POST", "/receipts", input); }
  /** `edit` from editOf: only what changed, and what it was when the form opened. */
  changeReceipt(id: string, edit: Edit<ReceiptEdit>) { return this.req("PATCH", `/receipts/${id}`, edit.body, edit.headers); }
  deleteReceipt(id: string) { return this.req<void>("DELETE", `/receipts/${id}`); }
  changeLine(id: string, edit: Edit<LineEdit>) { return this.req("PATCH", `/lines/${id}`, edit.body, edit.headers); }
  report(r: WorkReport) { return this.req<{ move_ids: string[]; repeated: boolean; summary: string }>("POST", "/work", r); }
  undo(by: { move_ids: string[] } | { return_id: string }) { return this.req<{ undone: number }>("POST", "/work/undo", by); }
  sendBack(id: string, input: { lines?: Array<{ line_id: string; qty: number }>; tracking_number?: string | null; carrier?: string | null; notes?: string | null }) {
    return this.req<{ id: string; return_number: string }>("POST", `/receipts/${id}/returns`, input);
  }
  invoice(id: string, whose: { customer_id?: string; new_customer?: boolean } = {}) { return this.req<{ order_id: string }>("POST", `/receipts/${id}/invoice`, whose); }
  async packingList(returnId: string) { return (await this.send("GET", `/returns/${returnId}/packing-list.pdf`)).blob(); }
}
