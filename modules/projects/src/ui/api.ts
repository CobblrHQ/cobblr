import { noteWorkspaceWrite, workspaceFetch, type Edit } from "@cobblr/platform-web";

export type ProjectStatus = "planning" | "active" | "blocked" | "done" | "abandoned";
export type Priority = "low" | "med" | "high" | "urgent";
export type TaskStatus = "todo" | "doing" | "done" | "blocked" | "cancelled";
export type Energy = "small" | "medium" | "large";

export interface Project {
  id: string;
  name: string;
  description: string | null;
  status: ProjectStatus;
  priority: Priority | null;
  start_date: string | null;
  target_date: string | null;
  completion_date: string | null;
  color: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  /** On a searched list, when the match was inside the project's words (its
   *  notes, its pattern's PDF) rather than its name: the line it was on. */
  snippet?: string;
}

export interface Task {
  id: string;
  project_id: string | null;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: Priority | null;
  energy: Energy | null;
  due_date: string | null;
  completed_at: string | null;
  order_within: number;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  project_name?: string | null;
  blocked_deps?: number;
  /** Who it is assigned to, by name (the `assignee` person field). */
  assignee_label?: string | null;
  /** The steps inside the task, in order. */
  checklist?: ChecklistItem[];
  /** Comes round again when done, or null. */
  repeat?: { every_n: number; every_unit: "day" | "week" | "month" | "year" } | null;
}

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface TaskDependency {
  id: string;
  task_id: string;
  depends_on_task_id: string | null;
  target_module: string | null;
  target_entity_type: string | null;
  target_entity_id: string | null;
  satisfied: boolean;
  note: string | null;
  created_at: string;
  /** Whether it still holds the task up: for a task dependency, the blocker is
   *  not done or cancelled; for a record dependency, nothing has satisfied it. */
  open?: boolean;
  blocker_title?: string | null;
  blocker_status?: TaskStatus | null;
}

export class ProjectsApi {
  constructor(
    private readonly slug: string,
    private readonly opts: { getToken: () => string | null; instance?: string },
  ) {}

  private base(): string {
    return `/api/v1/orgs/${this.slug}/modules/projects`;
  }

  /** Base for the primary-entity (projects) CRUD. Instance-scoped when
   *  an instance is set; the legacy module route otherwise. */
  private projectsBase(): string {
    return this.opts.instance
      ? `/api/v1/orgs/${this.slug}/instances/${this.opts.instance}/items`
      : `${this.base()}/projects`;
  }

  private async requestUrl<T>(method: string, url: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const token = this.opts.getToken();
    if (token) headers["Authorization"] = `Bearer ${token}`;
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
    const parsed = await res.json().catch(() => null);
    if (!res.ok) {
      const err = (parsed as { error?: { code?: string; message?: string; details?: unknown } } | null)?.error;
      // The status goes with it, so a page can tell a deleted record from a failed read (isRecordGone).
      throw Object.assign(new Error(err?.message ?? `HTTP ${res.status}`), { status: res.status, code: err?.code, details: err?.details });
    }
    if (wrote) noteWorkspaceWrite(url, res);
    return parsed as T;
  }

  private request<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    return this.requestUrl<T>(method, `${this.base()}${path}`, body, extra);
  }
  private projectsRequest<T>(method: string, subpath: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
    return this.requestUrl<T>(method, `${this.projectsBase()}${subpath}`, body, extra);
  }

  listProjects = () => this.projectsRequest<{ items: Project[] }>("GET", "");
  /** The table's search, on the server: it reads the pattern's own words,
   *  which the page does not hold. */
  searchProjects = (q: string) => this.projectsRequest<{ items: Project[] }>("GET", `?q=${encodeURIComponent(q)}`);
  getProject = (id: string) => this.projectsRequest<Project>("GET", `/${id}`);
  createProject = (b: {
    name: string;
    description?: string | null;
    status?: ProjectStatus;
    priority?: Priority | null;
    /** Instance custom fields (e.g. a Design's pattern_url / pattern_category)
     *  captured at creation. The create route routes these into metadata. */
    metadata?: Record<string, unknown>;
  }) => this.projectsRequest<Project>("POST", "", b);
  /** `edit` from editOf: only what changed, and what it was when the form opened (#7925). */
  updateProject = (id: string, edit: Edit<Record<string, unknown>>) =>
    this.projectsRequest<Project>("PATCH", `/${id}`, edit.body, edit.headers);
  /** `tasks` says what happens to the project's open tasks: deleted with it, or kept in the task list. Without it a project that has open tasks is refused with their count. */
  deleteProject = (id: string, tasks?: "delete" | "keep") => this.projectsRequest<void>("DELETE", `/${id}${tasks ? `?tasks=${tasks}` : ""}`);

  listTasks = async (q: { project_id?: string; status?: TaskStatus; energy?: Energy; assignee?: "me" | string } = {}) => {
    const params = new URLSearchParams();
    if (q.project_id) params.set("project_id", q.project_id);
    if (q.assignee) params.set("assignee", q.assignee);
    if (q.status) params.set("status", q.status);
    if (q.energy) params.set("energy", q.energy);
    const items: Task[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      if (cursor) params.set("cursor", cursor);
      const qs = params.toString();
      const page: { items: Task[]; next_cursor?: string | null } = await this.request("GET", `/tasks${qs ? `?${qs}` : ""}`);
      items.push(...page.items);
      cursor = page.next_cursor ?? null;
      if (cursor && seen.has(cursor)) throw new Error("The task list changed while it was loading. Please reload it.");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { items };
  };
  getTask = (id: string) => this.request<Task & { dependencies: TaskDependency[]; blocked_deps: number }>("GET", `/tasks/${id}`);
  createTask = (b: { project_id?: string | null; title: string; status?: TaskStatus; priority?: Priority | null; energy?: Energy | null }) =>
    this.request<Task>("POST", "/tasks", b);
  /** `edit` from editOf: only what changed, and what it was when the form opened (#7925). */
  updateTask = (id: string, edit: Edit<Record<string, unknown>>) =>
    this.request<Task>("PATCH", `/tasks/${id}`, edit.body, edit.headers);
  deleteTask = (id: string) => this.request<void>("DELETE", `/tasks/${id}`);
  /** A project's tasks in a new order, top first. */
  reorderTasks = (projectId: string, ids: string[]) =>
    this.request<{ ok: true }>("POST", "/tasks/reorder", { project_id: projectId, ids });

  addDependency = (taskId: string, b: {
    depends_on_task_id?: string;
    target_module?: string;
    target_entity_type?: string;
    target_entity_id?: string;
    note?: string;
  }) => this.request<TaskDependency>("POST", `/tasks/${taskId}/dependencies`, b);
  removeDependency = (taskId: string, depId: string) =>
    this.request<void>("DELETE", `/tasks/${taskId}/dependencies/${depId}`);

  // ── What a pattern needs: its yarns, hooks and needles ─────────────
  /** Read on open: a pattern never read is read now, one whose text named
   *  nothing asks the AI now (status `pending` meanwhile). */
  patternNeeds = (designId: string) =>
    this.request<PatternNeedsState>("GET", `/projects/${designId}/needs`);
  /** Read the pattern PDF again; rows nobody edited are replaced. */
  rereadPattern = (designId: string) =>
    this.request<PatternNeedsState>("POST", `/projects/${designId}/needs/read`, {});
  /** Pasted materials text, read into the needs (its words first, then AI). */
  readPastedMaterials = (designId: string, text: string) =>
    this.request<PatternExtract>("POST", `/projects/${designId}/extract-pattern`, { text });
  addNeed = (designId: string, b: PatternNeedInput) =>
    this.request<PatternNeed>("POST", `/projects/${designId}/needs`, b);
  updateNeed = (designId: string, needId: string, b: Partial<PatternNeedInput> & { length_choice?: string }) =>
    this.request<PatternNeed>("PATCH", `/projects/${designId}/needs/${needId}`, b);
  deleteNeed = (designId: string, needId: string) =>
    this.request<void>("DELETE", `/projects/${designId}/needs/${needId}`);
  /** Make a yarn requirement with this stash yarn (null lets it go). A second
   *  pick is a swap; `used_so_far_m` says what the old yarn gave. */
  useYarnFor = (designId: string, needId: string, b: { part_id: string | null; used_so_far_m?: number; used_so_far_units?: number }) =>
    this.request<PatternNeedsState>("POST", `/projects/${designId}/needs/${needId}/use`, b);
  /** Put what this requirement is missing on the shopping list. */
  shopNeed = (designId: string, needId: string) =>
    this.request<PatternNeedsState & { listed: boolean; title?: string }>("POST", `/projects/${designId}/needs/${needId}/shop`, {});

  /** Pull the finished-object photo out of the design's pattern PDF: the
   *  server extracts the embedded images, saves the largest as a core-file and
   *  attaches it to this design as role=photo. `fileId` is optional — omit to
   *  use the design's most-recent pattern PDF. */
  extractPatternImages = (designId: string, fileId?: string) =>
    this.request<PatternPhoto>(
      "POST",
      `/projects/${designId}/extract-pattern-images`,
      fileId ? { file_id: fileId } : {},
    );

  /** The pull's result for the design's pattern: what was extracted, which
   *  image the floor picked, which one is attached, and the strip of
   *  candidates. `pending` while a pull is running (the read starts one for a
   *  design that never had one). */
  patternPhoto = (designId: string) =>
    this.request<PatternPhotoState>("GET", `/projects/${designId}/pattern-photo`);
  /** Authed URL of a candidate's strip thumbnail (render via useImageSrc). */
  patternPhotoThumbUrl = (designId: string, index: number) =>
    `${this.base()}/projects/${designId}/pattern-photo/candidates/${index}/thumb`;
  /** Use one of the pattern's other images as the design's photo instead. */
  usePatternPhoto = (designId: string, index: number) =>
    this.request<PatternPhoto>("POST", `/projects/${designId}/pattern-photo/use`, { index });

  // ── core-files: the photos attached to a design ────────────────────
  private filesBase(): string {
    return `/api/v1/orgs/${this.slug}/modules/core-files`;
  }
  /** The photos attached to a design (role=photo). The attachments list
   *  endpoint doesn't filter by role, so we filter here. */
  listDesignPhotos = async (designId: string) => {
    const all = await this.requestUrl<{ items: Attachment[] }>(
      "GET",
      `${this.filesBase()}/attachments?source_module=projects&source_type=project&source_id=${encodeURIComponent(
        designId,
      )}`,
    );
    return { items: all.items.filter((a) => a.role === "photo") };
  };
  /** The served (auth'd) URL for a stored file's medium variant. */
  fileUrl = (fileId: string, variant: "medium" | "thumb" | "original" = "medium") =>
    `${this.filesBase()}/files/${fileId}/raw${variant === "original" ? "" : `?variant=${variant}`}`;

  // ── Cross-module: yarn allocation (inventory) for a design ──────────
  // The inventory module owns the allocation engine; we call it directly
  // (same org + auth). Reserve yarn against this project (target_entity_id),
  // then consume on done / release on cancel. available_qty already nets
  // reservations, so the stash shows what's free.
  private invBase(): string {
    return `/api/v1/orgs/${this.slug}/modules/inventory`;
  }
  /** The stash, as a picker reads it: one page, searched by what the
   *  person typed, or the rows for a known set of ids. all_instances: the
   *  stash lives in instances (yarn/hooks tables) and a design's picker
   *  must see them all. It used to be one capped page of 200 with no
   *  search, so a household with a few hundred grocery rows never saw its
   *  yarn in the picker at all (#3129); `next_cursor` says when the page
   *  is not the whole stash. */
  listInventoryParts = (opts: { search?: string; ids?: readonly string[]; limit?: number } = {}) => {
    const p = new URLSearchParams({ limit: String(opts.limit ?? 50), all_instances: "1" });
    const search = opts.search?.trim();
    if (search) p.set("search", search);
    if (opts.ids?.length) p.set("filter", JSON.stringify({ id: [...opts.ids] }));
    return this.requestUrl<{ items: InvPart[]; next_cursor: string | null }>("GET", `${this.invBase()}/parts?${p.toString()}`);
  };
  listDesignAllocations = (designId: string) =>
    this.requestUrl<{ items: DesignAllocation[] }>(
      "GET",
      `${this.invBase()}/allocations?target_entity_id=${encodeURIComponent(designId)}&limit=200`,
    );
  reserveYarn = (designId: string, partId: string, qty: number) =>
    this.requestUrl<DesignAllocation>("POST", `${this.invBase()}/allocations`, {
      part_id: partId,
      qty,
      target_module: "projects",
      target_entity_type: "projects:project",
      target_entity_id: designId,
      reason: "Reserved for a design",
    });
  setAllocationStatus = (id: string, status: "consumed" | "released") =>
    this.requestUrl<DesignAllocation>("PATCH", `${this.invBase()}/allocations/${id}/status`, { status });
}

export interface PatternExtract {
  ai: boolean;
  reason?: string;
  needs: PatternNeed[];
  read: PatternRead;
}
export type PatternNeedKind = "yarn" | "hook" | "needle" | "notion";
export interface PatternNeed {
  id: string;
  kind: PatternNeedKind;
  position: number;
  label: string | null;
  brand: string | null;
  product: string | null;
  color: string | null;
  color_code: string | null;
  weight: string | null;
  fiber: string | null;
  quantity: number | null;
  quantity_unit: string | null;
  unit_length_m: number | null;
  length_m: number | null;
  length_choices: { label: string; unit_length_m: number }[] | null;
  size_mm: number | null;
  size_label: string | null;
  source: "pattern" | "ai" | "hand";
  pattern_file_id: string | null;
  edited: boolean;
  /** The stash yarn it is made with. */
  part_id: string | null;
  /** Its line on the shopping list, when one was added. */
  list_item_id: string | null;
  /** When the finished pattern took it off the stash, and what that did. */
  settled_at: string | null;
  settle_note: string | null;
  /** What in the stash fits it (GET /needs only). */
  match?: NeedMatch | null;
}
export interface StashYarnFit {
  yarn: { id: string; name: string; free_units: number; unit: string | null; unit_length_m: number | null; partials_m: number[]; weight: string | null };
  fit: "same" | "stand-in";
  /** The pattern's own yarn line, another colour. */
  same_line: boolean;
  free_m: number | null;
  enough: boolean | null;
  short_m: number | null;
  short_units: number | null;
}
export interface NeedMatch {
  chosen: { id: string; name: string } | null;
  used_m: number;
  used_units: number;
  still_m: number | null;
  still_units: number | null;
  bound: { name: string; left_m: number }[];
  held_units: number;
  status: "have" | "short" | "none" | "unknown";
  short_m: number | null;
  short_units: number | null;
  fits: StashYarnFit[];
  tools: { id: string; name: string; size_mm: number | null; qty: number }[];
}
export type PatternNeedInput = Omit<PatternNeed, "id" | "position" | "length_choices" | "source" | "pattern_file_id" | "edited" | "part_id" | "list_item_id" | "settled_at" | "settle_note" | "match">;
export interface PatternRead {
  status: "none" | "pending" | "ready" | "empty" | "failed";
  method: "pattern" | "ai" | null;
  reason: string | null;
  pattern_file_id: string | null;
}
export interface PatternNeedsState {
  sewing?: {sizes:string[];supplies:{text:string;quantity:number|null;unit:string|null}[]};
  read: PatternRead;
  items: PatternNeed[];
}
export interface PatternPhoto {
  ok: boolean;
  reason?: string;
  file?: { id: string; width: number; height: number; bytes: number; mime_type: string };
  attachment_id?: string;
  candidates?: number;
}
export interface PatternPhotoCandidate {
  index: number;
  page: number;
  width: number;
  height: number;
  /** Passed the photograph floor (as opposed to a chart, logo or drawing). */
  photo: boolean;
}
export interface PatternPhotoState {
  status: "none" | "pending" | "ready";
  pattern_file_id: string | null;
  extracted: number;
  hero_index: number | null;
  used_index: number | null;
  photo_file_id: string | null;
  error: string | null;
  candidates: PatternPhotoCandidate[];
}
export interface Attachment {
  id: string;
  file_id: string;
  role: string | null;
  filename: string;
  mime_type: string;
  kind: string;
  width: number | null;
  height: number | null;
}
export interface InvPart {
  id: string;
  name: string;
  unit: string;
  qty: number;
  available_qty: number;
  metadata?: Record<string, unknown> | null;
}
export interface DesignAllocation {
  id: string;
  part_id: string;
  part_name: string | null;
  qty: string;
  status: "reserved" | "consumed" | "released";
  target_entity_id: string;
}
