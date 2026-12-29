// Thin fetch wrapper for the accounting REST surface. Auth via getToken().
// Routes mounted at /api/v1/orgs/:slug/modules/accounting/...

import { describeUnreadableBody, noteWorkspaceWrite, workspaceFetch, type Edit } from "@cobblr/platform-web";

import type { OpenRow, Sheet, TrialRow } from "../opening-sheet.js";

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";
export interface Account { id: string; number: string; name: string; type: AccountType; parent_id: string | null; role: string | null; archived: boolean; notes: string | null; metadata?: Record<string, unknown>; balance: number }
export interface EntryRow { id: string; number: number; entry_date: string; memo: string; kind: string; currency: string; home_currency: string; reverses_id: string | null; reversed: boolean; amount: number }
export interface EntryLine { id: string; account_id: string; number: string; name: string; debit: number; credit: number; memo: string | null }
export interface Entry extends Omit<EntryRow, "reversed" | "amount"> { fx_rate: number; reversed_by: { id: string; number: number } | null; lines: EntryLine[] }
export interface Period { id: string; name: string; starts_on: string; ends_on: string; status: "open" | "closed" | "locked" }
export interface ReportRow { account_id: string | null; number: string; name: string; amount: number }
export interface Agreement {
  agree: boolean; books_elsewhere: boolean; currency: string; as_of: string; unread: string[];
  checks: Array<{ key: string; label: string; records: number; books: number; difference: number; differences: Array<{ name: string; records: number; books: number; entries: string[] }>; behind: Array<{ name: string; amount: number }> }>;
}
export interface TrialBalance { as_of: string; currency: string; rows: Array<{ account_id: string; number: string; name: string; debit: number; credit: number }>; debits: number; credits: number; ties: boolean }
export interface ProfitAndLoss { from: string; to: string; currency: string; income: ReportRow[]; expenses: ReportRow[]; total_income: number; total_expenses: number; net_income: number }
export interface BalanceSheet { as_of: string; currency: string; assets: ReportRow[]; liabilities: ReportRow[]; equity: ReportRow[]; total_assets: number; total_liabilities: number; total_equity: number; ties: boolean }
export interface Settings { books: "cobblr" | "elsewhere"; starts_on: string; currency: string }
export type Side = "receivable" | "payable";
export interface OpenItem { id: string; side: Side; kind: "invoice" | "bill" | "credit" | "payment" | "refund"; owed: boolean; number: string; party_key: string; party_name: string; item_date: string; due_on: string | null; currency: string; tax: number; total: number; open: number; memo: string; method: string | null; entry_id: string; voided_on: string | null }
export interface ItemDetail extends OpenItem { bank_cancellation_required: boolean; matches: Array<{ id: string; amount: number; applied_on: string; item_id: string; kind: OpenItem["kind"]; number: string; item_date: string }> }
interface Buckets { current: number; d30: number; d60: number; d90: number; over: number; unapplied: number; total: number }
export interface Aging { side: Side; as_of: string; currency: string; rows: Array<Buckets & { party_key: string; party_name: string }>; totals: Buckets; control: { account: string; ledger: number; items: number; ties: boolean } }
export interface Statement { party_name: string; currency: string; currencies: string[]; from: string; to: string; opening: number; closing: number; rows: Array<{ id: string; date: string; kind: OpenItem["kind"] | "void"; number: string; due_on: string | null; amount: number; balance: number }> }
export interface Receipt { id: string; order_number: string | null; party_id: string | null; party_name: string; description: string; received_on: string; currency: string; fx_rate: number | null; left_qty: number; left_amount: number | null; posting_note: string | null }
export interface Bank { id: string; account_id: string; account_no: string; account_name: string; bank_name: string; routing: string; account_last4: string; shop_address: string | null; next_check_no: number; ach_company_id: string | null; check_layout: { position: "top" | "middle" | "bottom"; micr: boolean; signature_line: boolean; offset_x: number; offset_y: number }; positive_pay: { format: "csv" | "fixed"; header: boolean; date_format: string; issued_code: string; void_code: string } }
export interface Payee { address: string | null; routing: string | null; account_last4: string | null; account_type: "checking" | "savings" | null }
export interface Run { id: string; number: number; run_date: string; method: "check" | "ach"; bank_name: string; payments: number; total: number }
export interface Check { id: string; bank_id: string; bank_name: string; number: number; payee: string; amount: number; check_date: string; status: "issued" | "void"; void_reason: string | null; printed_at: string | null }
export interface OpeningPlan { as_of: string; currency: string; debits: number; credits: number; accounts: Array<{ account: string; name: string | null; to: string | null; how: "matched" | "new" | "ask"; type: AccountType | null }>; control: Array<{ side: Side; trial_balance: number | null; items: number; already: number; ties: boolean }>; known_items: number; new_items: number; problems: string[]; differs?: string[] }
export interface OpeningBody { trial_balance: TrialRow[]; receivable: OpenRow[]; payable: OpenRow[]; accept_differences?: boolean }
export interface Page<T> { items: T[]; total: number | null; complete: boolean }
export type NewLine = { account: string; debit?: number; credit?: number; memo?: string };

const query = (q: Record<string, string | number | null | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== null && v !== undefined && v !== "") p.set(k, String(v));
  const text = p.toString();
  return text ? `?${text}` : "";
};

export class AccountingApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export class AccountingApi {
  constructor(private readonly slug: string, private readonly getToken: () => string | null) {}

  private async req<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>, base = "/modules/accounting"): Promise<T> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const token = this.getToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const url = `/api/v1/orgs/${this.slug}${base}${path}`;
    const res = await workspaceFetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const wrote = method.toUpperCase() !== "GET";
    if (res.status === 204) {
      if (wrote) noteWorkspaceWrite(url, res);
      return undefined as T;
    }
    let parsed: unknown;
    // TEXT first: res.json() CONSUMES the body, so once it throws the one
    // thing that says what went wrong is gone. See describeUnreadableBody.
    const raw = await res.text();
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AccountingApiError(res.status, "non_json", describeUnreadableBody(res.status, raw));
    }
    if (!res.ok) {
      const e = (parsed as { error?: { code?: string; message?: string } }).error;
      throw new AccountingApiError(res.status, e?.code ?? "error", e?.message ?? `Request failed (${res.status})`);
    }
    if (wrote) noteWorkspaceWrite(url, res);
    return parsed as T;
  }

  accounts() { return this.req<Page<Account>>("GET", "/accounts"); }
  createAccount(body: { number: string; name: string; type: AccountType; parent_id: string | null; notes: string | null }) { return this.req<Account>("POST", "/accounts", body); }
  /** `edit` from editOf (#7925). */
  updateAccount(id: string, edit: Edit<Partial<Account>>) { return this.req<Account>("PATCH", `/accounts/${id}`, edit.body, edit.headers); }
  deleteAccount(id: string) { return this.req<void>("DELETE", `/accounts/${id}`); }

  entries(q: { from?: string; to?: string; account?: string; q?: string; limit?: number }) { return this.req<Page<EntryRow>>("GET", `/entries${query(q)}`); }
  entry(id: string) { return this.req<Entry>("GET", `/entries/${id}`); }
  postEntry(body: { date: string; memo: string; lines: NewLine[] }) { return this.req<{ id: string; number: number }>("POST", "/entries", body); }
  reverseEntry(id: string, body: { date?: string; memo?: string }) { return this.req<{ id: string; number: number }>("POST", `/entries/${id}/reverse`, body); }

  periods() { return this.req<Page<Period>>("GET", "/periods"); }
  addPeriod(body: { name: string; starts_on: string; ends_on: string }) { return this.req<Period>("POST", "/periods", body); }
  setPeriod(id: string, status: Period["status"]) { return this.req<Period>("POST", `/periods/${id}/status`, { status }); }
  removePeriod(id: string) { return this.req<void>("DELETE", `/periods/${id}`); }

  report<T>(name: string, q: { from?: string; to?: string }) { return this.req<T>("GET", `/reports/${name}${query(q)}`); }
  settings() { return this.req<Settings>("GET", "/settings"); }
  saveSettings(to: { books?: Settings["books"]; starts_on?: string }) { return this.req<Pick<Settings, "books" | "starts_on">>("PUT", "/settings", to); }

  aging(side: Side) { return this.req<Aging>("GET", `/aging/${side}`); }
  items(q: { side: Side; q?: string; party?: string; open?: boolean; limit?: number }) { return this.req<Page<OpenItem>>("GET", `/items${query({ ...q, open: q.open ? "true" : undefined })}`); }
  item(id: string) { return this.req<ItemDetail>("GET", `/items/${id}`); }
  statementPath(side: Side, q: { party: string; from?: string; to?: string; currency?: string; format?: string }) { return `/statements/${side}${query(q)}`; }
  statement(side: Side, q: { party: string; from?: string; to?: string; currency?: string }) { return this.req<Statement>("GET", this.statementPath(side, q)); }
  recordPayment(body: { request_id: string; side: Side; amount: number; date?: string; method?: string; reference?: string; account?: string; party?: string; items?: Array<{ id: string; amount?: number }> }) { return this.req<{ on_account: number }>("POST", "/payments", body); }
  credit(id: string, body: { amount: number; reason?: string }) { return this.req<unknown>("POST", `/items/${id}/credit`, body); }
  refund(id: string, body: { amount: number; reference?: string; account?: string }) { return this.req<unknown>("POST", `/items/${id}/refund`, body); }
  voidItem(id: string, unapply: boolean, bank_cancelled = false) { return this.req<unknown>("POST", `/items/${id}/void`, { unapply, bank_cancelled }); }
  match(owed: string, settles: string) { return this.req<unknown>("POST", "/matches", { owed, settles }); }
  unmatch(id: string) { return this.req<void>("DELETE", `/matches/${id}`); }

  receipts() { return this.req<Page<Receipt>>("GET", "/receipts"); }
  enterBill(body: { vendor?: string; number: string; date: string; due_on: string; currency: string; accept_differences: boolean; lines: Array<{ amount: number; receipt?: string; qty?: number; account?: string; description?: string }> }) { return this.req<unknown>("POST", "/bills", body); }
  dueBills(by: string) { return this.req<Page<OpenItem>>("GET", `/bills/due${query({ by })}`); }
  banks() { return this.req<Page<Bank>>("GET", "/banks"); }
  saveBank(body: unknown) { return this.req<Bank>("PUT", "/banks", body); }
  payee(party: string) { return this.req<{ payee: Payee | null }>("GET", `/payees${query({ party })}`); }
  savePayee(body: { vendor: string } & Record<string, string>) { return this.req<Payee>("PUT", "/payees", body); }
  runs() { return this.req<Page<Run>>("GET", "/runs"); }
  payBills(body: { bank: string; method: "check" | "ach"; bills: Array<{ id: string }> }) { return this.req<unknown>("POST", "/runs", body); }
  checks() { return this.req<Page<Check>>("GET", "/checks"); }
  voidCheck(id: string, reprint: boolean) { return this.req<{ voided: number; check: { number: number } | null }>("POST", `/checks/${id}/void`, { reprint }); }

  /** The importer reads the file; the books only take the rows. */
  readSheet(file_b64: string, filename: string) { return this.req<{ sheets: Array<Omit<Sheet, "rows"> & { preview: Sheet["rows"] }> }>("POST", "/understand", { file_b64, filename, locale: navigator.language, all_rows: true }, undefined, "/modules/core-import/sheets"); }
  checkOpening(body: OpeningBody) { return this.req<OpeningPlan>("POST", "/opening/check", body); }
  importOpening(body: OpeningBody) { return this.req<OpeningPlan & { entry_number: number | null }>("POST", "/opening", body); }

  /** A file the server wrote, fetched with the sign-in and saved by the browser. */
  async file(path: string, body?: unknown): Promise<Blob> {
    const token = this.getToken();
    const res = await workspaceFetch(`/api/v1/orgs/${this.slug}/modules/accounting${path}`, { method: body === undefined ? "GET" : "POST", headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) {
      const said = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      throw new AccountingApiError(res.status, said?.error?.code ?? "error", said?.error?.message ?? `The file could not be made (${res.status}).`);
    }
    return res.blob();
  }
}
