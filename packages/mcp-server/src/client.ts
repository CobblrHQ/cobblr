// Thin HTTP client over the Cobblr REST API.
//
// The MCP server adds NO new backend — every tool maps onto an existing
// /api/v1 endpoint. This client just attaches the bearer token, resolves the
// workspace slug, and normalises errors into a shape the tools can surface.

// EGRESS-FILE: operator-configured - the MCP server calls the instance address it was started with
import { createHash } from "node:crypto";
import type { Config } from "./config.js";
import { requestHeaders, workspaceLinks, type WorkspaceApi } from "@cobblr/workspace-tools";

export class CobblrApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = "CobblrApiError";
  }
}

export interface OrgSummary {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export class CobblrClient {
  constructor(private cfg: Config) {}

  /** The workspace used when a tool names none, or null. */
  get defaultSlug(): string | null {
    return this.cfg.defaultOrgSlug || null;
  }

  /** A token held to one workspace can only ever use that one, so it is the
   *  default when the person configured none. */
  pinWorkspace(slug: string): void {
    if (!this.cfg.defaultOrgSlug) this.cfg = { ...this.cfg, defaultOrgSlug: slug };
  }

  /** Who this token is, and what it may do (`token`: access, workspace). */
  me(): Promise<unknown> {
    return this.request("GET", "/me");
  }

  /** The workspace slug to use: explicit arg → configured default → error. */
  resolveSlug(explicit?: string | null): string {
    const slug = (explicit ?? "").trim() || this.cfg.defaultOrgSlug;
    if (!slug) {
      throw new CobblrApiError(
        400,
        "no_workspace",
        "No workspace specified. Pass `workspace` (the org slug), or set COBBLR_ORG_SLUG. Use the `cobblr_list_workspaces` tool to see available slugs.",
      );
    }
    return slug;
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.cfg.baseUrl}${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.cfg.token}`,
          // Says the call comes from an assistant over MCP, so the activity
          // row reads "via MCP" rather than as a hand edit (#3833).
          "x-cobblr-client": "mcp",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new CobblrApiError(
        0,
        "network_error",
        `Could not reach Cobblr at ${url}: ${e instanceof Error ? e.message : String(e)}. Check COBBLR_BASE_URL and that the install is running.`,
      );
    }

    const text = await res.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const err =
        parsed && typeof parsed === "object" && "error" in parsed
          ? (parsed as { error: { code?: string; message?: string; details?: unknown } }).error
          : undefined;
      throw new CobblrApiError(
        res.status,
        err?.code ?? `http_${res.status}`,
        err?.message ?? `Request failed: ${method} ${path} → ${res.status}`,
        err?.details ?? parsed,
      );
    }

    return parsed as T;
  }

  /** A WorkspaceApi (the @cobblr/workspace-tools transport seam) bound to one
   *  workspace. Non-throwing on HTTP errors — registry tools turn a status
   *  into an honest { ok:false, error } result themselves. */
  workspaceApi(slug: string, marks: Record<string, string> = {}): WorkspaceApi {
    const base = `${this.cfg.baseUrl}/orgs/${encodeURIComponent(slug)}`;
    const token = this.cfg.token;
    // The install this server talks to is the one the person uses, so its
    // REST root is a link they can open; the web app is on the same origin
    // only when the root is the standard /api/v1 under it.
    const origin = /\/api\/v1$/.test(this.cfg.baseUrl) ? this.cfg.baseUrl.replace(/\/api\/v1$/, "") : null;
    return {
      link: workspaceLinks({ apiBase: this.cfg.baseUrl, appOrigin: origin }, slug),
      // This server's token on this workspace: its reads judge its changes.
      readerScope: `mcp:${createHash("sha256").update(token).digest("hex").slice(0, 32)}:${slug}`,
      async request(method, path, body, opts) {
        let res: Response;
        try {
          res = await fetch(`${base}${path}`, {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              "x-cobblr-client": "mcp",
              // A script's door mark (cobblr_run), or nothing: it only ever
              // makes the request less trusted at the api.
              ...marks,
              ...(body !== undefined ? { "content-type": "application/json" } : {}),
              ...requestHeaders(opts),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
          });
        } catch (e) {
          return {
            status: 0,
            body: { error: { code: "network_error", message: e instanceof Error ? e.message : String(e) } },
          };
        }
        const text = await res.text();
        let parsed: unknown = {};
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = { raw: text };
          }
        }
        return { status: res.status, body: (parsed ?? {}) as Record<string, unknown> };
      },
    };
  }

  // ── Workspace discovery ──────────────────────────────────────────────
  listOrgs(): Promise<{ items: OrgSummary[] }> {
    return this.request("GET", "/orgs");
  }

  // ── Operate any app's data (generic entity + action surface) ─────────
  // These wrap the kernel's generic registry endpoints, so they cover EVERY
  // module and every app a user builds — read records, discover the verbs that
  // apply, and invoke them. No per-module code.
  private orgBase(slug: string): string {
    return `/orgs/${encodeURIComponent(slug)}`;
  }

  listEntityKinds(slug: string): Promise<{ items: unknown[] }> {
    return this.request("GET", `${this.orgBase(slug)}/entity-kinds`);
  }

  listEntities(
    slug: string,
    kind: string,
    opts?: { q?: string; limit?: number; filter?: Record<string, string> },
  ): Promise<{ items: unknown[] }> {
    const p = new URLSearchParams();
    if (opts?.q) p.set("q", opts.q);
    if (opts?.limit) p.set("limit", String(opts.limit));
    if (opts?.filter) for (const [k, v] of Object.entries(opts.filter)) p.set(`filter[${k}]`, v);
    const qs = p.toString();
    // `kind` is `module:kind` — safe path chars, passed raw (matches the app's own usage).
    return this.request("GET", `${this.orgBase(slug)}/entities/${kind}${qs ? `?${qs}` : ""}`);
  }

  getEntity(slug: string, kind: string, id: string): Promise<unknown> {
    return this.request("GET", `${this.orgBase(slug)}/entities/${kind}/${encodeURIComponent(id)}`);
  }

  listActions(slug: string): Promise<{ items: unknown[] }> {
    return this.request("GET", `${this.orgBase(slug)}/registered-actions`);
  }

  invokeAction(
    slug: string,
    actionId: string,
    entityKind: string,
    entityId: string,
    args?: Record<string, unknown>,
  ): Promise<unknown> {
    return this.request("POST", `${this.orgBase(slug)}/actions/invoke`, {
      actionId,
      entityKind,
      entityId,
      args,
    });
  }

  // ── core-authoring (the AI app-builder) ──────────────────────────────
  private authoringBase(slug: string): string {
    return `/orgs/${encodeURIComponent(slug)}/modules/core-authoring`;
  }

  listTemplates(slug: string): Promise<{ items: unknown[] }> {
    return this.request("GET", `${this.authoringBase(slug)}/templates`);
  }

  getTemplate(slug: string, id: string): Promise<unknown> {
    return this.request(
      "GET",
      `${this.authoringBase(slug)}/templates/${encodeURIComponent(id)}`,
    );
  }

  matchTemplate(slug: string, intent: string): Promise<unknown> {
    return this.request("POST", `${this.authoringBase(slug)}/match-template`, { intent });
  }

  authoringContext(slug: string, selectedKinds?: string[]): Promise<unknown> {
    return this.request("POST", `${this.authoringBase(slug)}/context`, {
      selected_kinds: selectedKinds,
    });
  }

  authoringCompile(
    slug: string,
    intent: string,
    selectedKinds?: string[],
    task?: string,
    baseTemplateId?: string,
  ): Promise<{ draft_id: string; prompt: string; warnings?: unknown }> {
    return this.request("POST", `${this.authoringBase(slug)}/compile`, {
      intent,
      selected_kinds: selectedKinds,
      task,
      base_template_id: baseTemplateId,
    });
  }

  authoringCandidate(slug: string, draftId: string, manifest: unknown): Promise<unknown> {
    return this.request(
      "POST",
      `${this.authoringBase(slug)}/drafts/${encodeURIComponent(draftId)}/candidate`,
      { manifest },
    );
  }

  authoringRepairPrompt(slug: string, draftId: string): Promise<{ prompt: string }> {
    return this.request(
      "POST",
      `${this.authoringBase(slug)}/drafts/${encodeURIComponent(draftId)}/repair-prompt`,
    );
  }

  authoringApply(slug: string, draftId: string, confirm = true): Promise<unknown> {
    return this.request(
      "POST",
      `${this.authoringBase(slug)}/drafts/${encodeURIComponent(draftId)}/apply`,
      { confirm },
    );
  }

  authoringListDrafts(slug: string): Promise<{ items: unknown[] }> {
    return this.request("GET", `${this.authoringBase(slug)}/drafts`);
  }

  authoringGetDraft(slug: string, draftId: string): Promise<unknown> {
    return this.request(
      "GET",
      `${this.authoringBase(slug)}/drafts/${encodeURIComponent(draftId)}`,
    );
  }

  // ── bundles (validate / install directly, for hand-authored manifests) ─
  validateBundle(slug: string, manifest: unknown, autoEnable?: boolean): Promise<unknown> {
    return this.request("POST", `/orgs/${encodeURIComponent(slug)}/bundles/validate`, {
      manifest,
      autoEnable,
    });
  }

  installBundle(slug: string, manifest: unknown, confirm?: boolean): Promise<unknown> {
    return this.request("POST", `/orgs/${encodeURIComponent(slug)}/bundles/install`, {
      manifest,
      confirm,
    });
  }

  // ── Browser driving (Feature 3) ──────────────────────────────────
  driveRequestWindow(slug: string): Promise<unknown> {
    return this.request("POST", `/orgs/${encodeURIComponent(slug)}/drive/driver/request`, {});
  }
  driveNavigate(slug: string, path: string): Promise<unknown> {
    return this.request("POST", `/orgs/${encodeURIComponent(slug)}/drive/driver/navigate`, { path });
  }
  driveStatus(slug: string): Promise<unknown> {
    return this.request("GET", `/orgs/${encodeURIComponent(slug)}/drive/status`);
  }
  drivePresent(slug: string, payload: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", `/orgs/${encodeURIComponent(slug)}/drive/driver/present`, payload);
  }
  driveObserve(slug: string): Promise<unknown> {
    return this.request("GET", `/orgs/${encodeURIComponent(slug)}/drive/driver/observe`);
  }
}
