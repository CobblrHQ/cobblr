// Fetch wrapper for /api/v1/orgs/:slug/modules/workforce/...
import { describeUnreadableBody, noteWorkspaceWrite, workspaceFetch } from "@cobblr/platform-web";

export interface Worker {
  id: string;
  metadata?: Record<string, unknown>;
  name: string;
  employee_no: string | null;
  badge_code?: string | null;
  has_pin: boolean;
  user_id: string | null;
  crew_id: string | null;
  shift_id: string | null;
  default_pay_code_id: string | null;
  active: boolean;
  notes: string | null;
}
export interface Skill { id: string; skill: string; issued_on: string | null; expires_on: string | null; notes: string | null; current: boolean }
export type WorkerDetail = Worker & { skills: Skill[] };
export interface OnFloor { worker_id: string; worker: string; crew: string | null; clocked_in_at: string | null; on: string | null }
export interface Crew { id: string; name: string; notes: string | null }
export interface Shift { id: string; name: string; start_time: string; end_time: string; unpaid_break_minutes: number; days: number[] }
export interface PayCode { id: string; code: string; name: string; multiplier: string; archived: boolean }
export interface Settings { daily_overtime_after_minutes: number | null; weekly_overtime_after_minutes: number | null; week_starts_on: number; overtime_pay_code_id: string | null }
export interface Setup { crews: Crew[]; shifts: Shift[]; pay_codes: PayCode[]; settings: Settings }
export interface HoursDay { worker_id: string; worker: string; day: string; clock_minutes: number; operation_minutes: number; unaccounted_minutes: number; regular_minutes: number; overtime_minutes: number }
export interface Entry { id: string; worker: string; clocked_in_at: string; clocked_out_at: string | null; pay_code_id: string | null; pay_code: string | null; edited_at: string | null }
export interface Hours {
  days: HoursDay[];
  entries: Entry[];
  open_entries: { entry_id: string; worker: string; clocked_in_at: string }[];
}

/** Somebody on the workspace's People list; worker_id when they already clock in. */
export interface ListedPerson { person_id: string; name: string; member: boolean; worker_id: string | null }

export class WorkforceApi {
  constructor(private slug: string, private getToken: () => string | null) {}

  /** The signed-in token, for keeping a half-typed form under its owner. */
  token(): string | null {
    return this.getToken();
  }

  private headers(json: boolean): Record<string, string> {
    const h: Record<string, string> = {};
    if (json) h["Content-Type"] = "application/json";
    const token = this.getToken();
    if (token) h["Authorization"] = `Bearer ${token}`;
    return h;
  }

  private address(path: string) {
    return `/api/v1/orgs/${this.slug}/modules/workforce${path}`;
  }

  async req<T = unknown>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    const url = this.address(path);
    const res = await workspaceFetch(url, { method, headers: { ...this.headers(body !== undefined), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 204) {
      noteWorkspaceWrite(url, res);
      return undefined as T;
    }
    const raw = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(describeUnreadableBody(res.status, raw));
    }
    if (!res.ok) throw new Error((parsed as { error?: { message?: string } }).error?.message ?? `Request failed (${res.status})`);
    if (method !== "GET") noteWorkspaceWrite(url, res);
    return parsed as T;
  }

  /** An operation answers { ok, data, summary }. */
  operate<T = unknown>(method: string, path: string, body?: unknown) {
    return this.req<{ data: T; summary?: string }>(method, path, body);
  }

  today() { return this.req<{ items: OnFloor[] }>("GET", "/today"); }
  workers(q: string, offset: number) { return this.req<{ items: Worker[]; total: number; complete: boolean }>("GET", `/workers?${new URLSearchParams({ q, offset: String(offset), limit: "100" })}`); }
  people() { return this.req<{ items: ListedPerson[] }>("GET", "/people"); }
  worker(id: string) { return this.req<WorkerDetail>("GET", `/workers/${id}`); }
  async setup() { return (await this.operate<Setup>("GET", "/setup")).data; }
  async hours(from: string, to: string) { return (await this.operate<Hours>("GET", `/hours?${new URLSearchParams({ from, to })}`)).data; }

  async payroll(from: string, to: string): Promise<{ blob: Blob; open: number }> {
    const res = await workspaceFetch(this.address(`/payroll.csv?${new URLSearchParams({ from, to })}`), { headers: this.headers(false) });
    if (!res.ok) throw new Error(`The payroll file could not be made (${res.status}).`);
    return { blob: await res.blob(), open: Number(res.headers.get("X-Open-Entries-Count") ?? "0") };
  }
}
