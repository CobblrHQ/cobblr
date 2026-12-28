// Thin fetch wrapper for the knowledge REST surface. Auth via getToken().
// Routes are mounted at /api/v1/orgs/:slug/modules/knowledge/...

import { describeUnreadableBody, noteWorkspaceWrite, uploadJson, UploadError, walkPages, workspaceFetch, type Edit } from "@cobblr/platform-web";

export interface Entry {
  id: string;
  title: string;
  body: string | null;
  kind: string | null;
  pinned: boolean;
  code: string | null;
  image_path: string | null;
  /** Custom fields a bundle or a person defines for entries. */
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  /** Under revision control: title, body and image are the released revision's. */
  controlled?: boolean;
  doc_status?: DocStatus | null;
  rev?: string | null;
  effective_date?: string | null;
  read_by?: "nobody" | "everyone" | "named";
}

export type DocStatus = "unreleased" | "released" | "obsolete";
export interface Revision {
  id: string;
  entry_id: string;
  rev: string;
  title: string;
  body: string | null;
  image_path: string | null;
  change_notes: string | null;
  status: "draft" | "in_review" | "approved" | "released" | "obsolete";
  effective_date: string | null;
  read_again: boolean;
  returned_note: string | null;
  approval_note: string | null;
  submitted_at: string | null;
  approved_at: string | null;
  released_at: string | null;
  obsoleted_at: string | null;
  submitted_by_name: string | null;
  approved_by_name: string | null;
  created_by_name: string | null;
  metadata?: Record<string, unknown>;
  updated_at: string;
}
export interface ReaderRow {
  kind: string;
  id: string;
  name: string;
  state: "read" | "again" | "unread";
  rev: string | null;
  at: string | null;
}
export interface DocumentView {
  entry: Entry;
  open: (Revision & { asked_name: string | null }) | null;
  revisions: Array<Omit<Revision, "body">>;
  read_by: "nobody" | "everyone" | "named";
  readers: ReaderRow[];
  also_read: ReaderRow[];
  mine: { on_list: boolean; state: ReaderRow["state"]; rev: string | null } | null;
  attached_to: Array<{ kind: string; id: string; title: string; url: string | null }>;
  today: string;
}
export interface AttachedDocument {
  id: string;
  title: string;
  code: string | null;
  kind: string | null;
  controlled: boolean;
  doc_status: DocStatus | null;
  rev: string | null;
  effective_date: string | null;
  to_read: boolean;
}
export type RevisionInput = Partial<Pick<Revision, "rev" | "title" | "body" | "image_path" | "change_notes" | "effective_date" | "read_again" | "metadata">>;

export type EntryInput = {
  title: string;
  body?: string | null;
  kind?: string | null;
  pinned?: boolean;
  code?: string | null;
  image_path?: string | null;
  metadata?: Record<string, unknown>;
  /** A new entry only: start it as draft A of a controlled document. */
  controlled?: boolean;
};

export class KnowledgeApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export class KnowledgeApi {
  constructor(private readonly slug: string, readonly getToken: () => string | null) {}

  private async req<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    const headers: Record<string, string> = { ...extra };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const token = this.getToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const url = `/api/v1/orgs/${this.slug}/modules/knowledge${path}`;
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
      throw new KnowledgeApiError(res.status, "non_json", describeUnreadableBody(res.status, raw));
    }
    if (!res.ok) {
      const e = (parsed as { error?: { code?: string; message?: string } }).error;
      throw new KnowledgeApiError(res.status, e?.code ?? "error", e?.message ?? `Request failed (${res.status})`);
    }
    if (wrote) noteWorkspaceWrite(url, res);
    return parsed as T;
  }

  listEntries(opts?: { pinned?: boolean; kind?: string; q?: string }) {
    const qs = new URLSearchParams();
    if (opts?.pinned) qs.set("pinned", "1");
    if (opts?.kind) qs.set("kind", opts.kind);
    if (opts?.q) qs.set("q", opts.q);
    // Every entry, not the first page: the route answers a page and the total.
    return walkPages<Entry>((offset, limit) => {
      const page = new URLSearchParams(qs);
      page.set("limit", String(limit));
      page.set("offset", String(offset));
      return this.req<{ items: Entry[]; total?: number | null; complete?: boolean }>("GET", `/entries?${page}`);
    });
  }
  /** The first few entries a typed name finds, for a picker. */
  findEntries(q: string) {
    return this.req<{ items: Entry[] }>("GET", `/entries?${new URLSearchParams({ ...(q ? { q } : {}), limit: "12" })}`);
  }
  getEntry(id: string) {
    return this.req<Entry>("GET", `/entries/${id}`);
  }
  createEntry(body: EntryInput) {
    return this.req<Entry>("POST", "/entries", body);
  }
  /** `edit` from editOf: only what changed, and what it was when the form opened (#7925). */
  updateEntry(id: string, edit: Edit<EntryInput>) {
    return this.req<Entry>("PATCH", `/entries/${id}`, edit.body, edit.headers);
  }
  deleteEntry(id: string) {
    return this.req<void>("DELETE", `/entries/${id}`);
  }
  document(id: string) {
    return this.req<DocumentView>("GET", `/entries/${id}/document`);
  }
  revision(id: string) {
    return this.req<Revision>("GET", `/revisions/${id}`);
  }
  updateRevision(id: string, edit: Edit<RevisionInput>) {
    return this.req<Revision>("PATCH", `/revisions/${id}`, edit.body, edit.headers);
  }
  discardRevision(id: string) {
    return this.req<void>("DELETE", `/revisions/${id}`);
  }
  toRead() {
    return this.req<{ items: Array<Pick<Entry, "id" | "title" | "rev">>; total: number }>("GET", "/to-read");
  }
  // RECORD-LINK-OK: an api address under /records, not a page a person opens.
  documentsOn(kind: string, id: string) {
    return this.req<{ items: AttachedDocument[] }>("GET", `/records/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/documents`);
  }
  // RECORD-LINK-OK: an api address under /records, not a page a person opens.
  pinsOn(kind: string, id: string) {
    return this.req<{ items: PinnedDocument[] }>("GET", `/records/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/pins`);
  }
  async uploadImage(id: string, file: File): Promise<{ image_path: string }> {
    const token = this.getToken();
    const form = new FormData();
    form.append("file", file);
    try {
      return await uploadJson<{ image_path: string }>(`/api/v1/orgs/${this.slug}/modules/knowledge/entries/${id}/image`, form, { token, file });
    } catch (err) {
      if (err instanceof UploadError) throw new KnowledgeApiError(err.status, err.code, err.message);
      throw err;
    }
  }
}

/** A document a record was released against: the revision it keeps, and any newer one nobody has decided about. */
export interface PinnedDocument {
  id: string;
  revision_id: string;
  entry_id: string;
  title: string;
  code: string | null;
  category: string | null;
  rev: string;
  file: string | null;
  pinned_at: string;
  pinned_by_name: string | null;
  newer: { rev: string; released_at: string | null } | null;
  decided: { decision: "keep" | "move"; rev: string | null; reason: string | null; by_name: string | null; at: string } | null;
  sentence: string | null;
}
