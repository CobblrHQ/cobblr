// /configuration/apps — author worker apps (H1, Tier A) in the admin
// shell. Structured editor (no freeform canvas): an app is pages →
// blocks, each block bound to an existing view / kind / action /
// capability via dropdowns. Saved apps render in the member portal via
// the App Player. Members only ever see apps + fields their
// capabilities allow — the server enforces it; this page is authoring.

import { errorSentence } from "@cobblr/platform-web";
import { productName, QueryError } from "@cobblr/platform-web";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Plus, Trash2, ArrowUp, ArrowDown, ExternalLink, Monitor } from "lucide-react";
import { Modal, useConfirm, usePageTitle, useToast } from "@cobblr/platform-web";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { ThemeEditor } from "../components/ThemeEditor";
import { AppCodeNotice, CustomBlock } from "../features/apps/AppBlocks";
import { pageFacts, type AppPageFacts } from "../lib/app-page";
import { ConfigHeaderActions } from "../components/ConfigPageHeader";
import {
  api,
  type AppBlock,
  type AppTheme,
  type AppPage,
  type WorkspaceApp,
  type WorkspaceAppMeta,
} from "../lib/api";
import type { AppSourceListing } from "@cobblr/platform-contract/app-sources";

/** The blocks a person adds: custom_waiting is only what the server sends for held code, and
 *  `source` blocks are offered one per declared source (below), not as one type. */
type AuthorableType = Exclude<AppBlock["type"], "custom_waiting" | "source">;
const BLOCK_TYPES: AuthorableType[] = [
  "markdown",
  "view",
  "stat",
  "form",
  "action",
  "record",
  "scan",
  "custom",
];

export function AppsConfigPage() {
  usePageTitle("Apps");
  const { activeSlug } = useActiveOrg();
  const slug = activeSlug ?? "";
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [editing, setEditing] = useState<WorkspaceApp | null>(null);
  const [creating, setCreating] = useState(false);
  const [newAppName, setNewAppName] = useState("");

  const apps = useQuery({
    queryKey: ["config-apps", slug],
    queryFn: () => api.listApps(slug),
    enabled: !!slug,
  });
  const views = useQuery({
    queryKey: ["config-views", slug],
    queryFn: () => api.listSavedViews(slug),
    enabled: !!slug,
  });
  const kinds = useQuery({
    queryKey: ["config-kinds", slug],
    queryFn: () => api.listEntityKinds(slug),
    enabled: !!slug,
  });
  // What an app may show beyond records: a block per source a module or the
  // kernel declares, so a module that declares one is offered here with no
  // change to this page (app-sources).
  const appSources = useQuery({
    queryKey: ["app-sources", slug],
    queryFn: () => api.listAppSources(slug),
    enabled: !!slug,
  });
  const grantable = useQuery({
    queryKey: ["config-grantable", slug],
    queryFn: () => api.listGrantableActions(slug),
    enabled: !!slug,
  });

  async function openApp(meta: WorkspaceAppMeta) {
    const full = await api.getApp(slug, meta.slug);
    setEditing(full);
  }
  function createApp() {
    setNewAppName("");
    setCreating(true);
  }
  const newAppSlug = newAppName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  async function submitCreateApp() {
    const name = newAppName.trim();
    if (!name) return;
    try {
      const created = await api.createApp(slug, { slug: newAppSlug, name, pages: [] });
      await qc.invalidateQueries({ queryKey: ["config-apps", slug] });
      setCreating(false);
      setEditing(created);
    } catch (e) {
      toast.error(errorSentence(e, "Couldn't create app."));
    }
  }
  async function save() {
    if (!editing) return;
    try {
      await api.updateApp(slug, editing.slug, {
        name: editing.name,
        visible_capability: editing.visible_capability,
        pages: editing.pages,
        theme: editing.theme ?? null,
      });
      await qc.invalidateQueries({ queryKey: ["config-apps", slug] });
      toast.success("App saved.");
    } catch (e) {
      toast.error(errorSentence(e, "Save failed."));
    }
  }
  async function remove(meta: WorkspaceAppMeta) {
    const ok = await confirm({ title: `Delete "${meta.name}"?`, message: "This removes the app for everyone.", confirmLabel: "Delete", destructive: true });
    if (!ok) return;
    await api.deleteApp(slug, meta.slug);
    await qc.invalidateQueries({ queryKey: ["config-apps", slug] });
    if (editing?.slug === meta.slug) setEditing(null);
  }

  // ── editor mutation helpers (immutable updates on `editing`) ──
  const setPages = (pages: AppPage[]) => setEditing((a) => (a ? { ...a, pages } : a));
  const setTheme = (patch: Partial<NonNullable<WorkspaceApp["theme"]>> | null) =>
    setEditing((a) => (a ? { ...a, theme: patch === null ? null : { ...(a.theme ?? {}), ...patch } } : a));
  const addPage = () =>
    editing &&
    setPages([...editing.pages, { slug: `page-${editing.pages.length + 1}`, title: "New page", blocks: [] }]);
  const updatePage = (pi: number, patch: Partial<AppPage>) =>
    editing && setPages(editing.pages.map((p, i) => (i === pi ? { ...p, ...patch } : p)));
  const removePage = (pi: number) => editing && setPages(editing.pages.filter((_, i) => i !== pi));
  const addBlock = (pi: number, type: AuthorableType | "source", source?: string) => {
    if (!editing) return;
    const fresh: AppBlock = type === "source" ? { type, source: source ?? "" } : defaultBlock(type);
    updatePage(pi, { blocks: [...editing.pages[pi]!.blocks, fresh] });
  };
  const updateBlock = (pi: number, bi: number, block: AppBlock) =>
    editing &&
    updatePage(pi, { blocks: editing.pages[pi]!.blocks.map((b, i) => (i === bi ? block : b)) });
  const removeBlock = (pi: number, bi: number) =>
    editing && updatePage(pi, { blocks: editing.pages[pi]!.blocks.filter((_, i) => i !== bi) });
  const moveBlock = (pi: number, bi: number, dir: -1 | 1) => {
    if (!editing) return;
    const blocks = [...editing.pages[pi]!.blocks];
    const ni = bi + dir;
    if (ni < 0 || ni >= blocks.length) return;
    [blocks[bi], blocks[ni]] = [blocks[ni]!, blocks[bi]!];
    updatePage(pi, { blocks });
  };

  return (
    <div className="space-y-5">
      <ConfigHeaderActions>
        <button
          type="button"
          onClick={createApp}
          className="inline-flex items-center gap-1.5 rounded-md bg-slate-700 hover:bg-slate-600 text-mortar-50 text-sm font-medium px-3 py-1.5"
        >
          <Plus size={14} /> New app
        </button>
      </ConfigHeaderActions>

      <Modal
        open={creating}
        onClose={() => setCreating(false)}
        title="New app"
        subtitle="A structured worker app for the member portal."
      >
        <form
          onSubmit={(e) => { e.preventDefault(); void submitCreateApp(); }}
          className="flex flex-col gap-3"
        >
          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-widest text-faint">App name</span>
            <input
              autoFocus
              value={newAppName}
              onChange={(e) => setNewAppName(e.target.value)}
              placeholder="e.g. Front Desk"
              className="w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900"
            />
          </label>
          {newAppName.trim() ? (
            <p className="text-xs text-faint">URL slug: <span className="font-mono text-accent">{newAppSlug || "—"}</span></p>
          ) : null}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setCreating(false)} className="text-sm px-3 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800">Cancel</button>
            <button type="submit" disabled={!newAppName.trim()} className="inline-flex items-center gap-1.5 rounded-md bg-slate-700 hover:bg-slate-600 disabled:opacity-50 text-mortar-50 text-sm font-medium px-3 py-1.5">Create</button>
          </div>
        </form>
      </Modal>

      <div className="grid grid-cols-3 gap-4">
        {/* App list */}
        <div className="space-y-2">
          {apps.isLoading && (
            <div className="text-xs text-faint italic p-3">Loading…</div>
          )}
          {apps.isError && !apps.isLoading && (
            <div className="text-xs text-ember-500 italic p-3">
              Couldn't load apps.
            </div>
          )}
          {(apps.data?.items ?? []).map((a) => (
            <div
              key={a.id}
              className={
                "rounded-lg border p-3 flex items-center gap-2 cursor-pointer transition " +
                (editing?.slug === a.slug
                  ? "border-accent bg-cobble-50/40 dark:bg-cobble-900/20"
                  : "border-line dark:border-slate-700 bg-surface dark:bg-slate-900 hover:border-cobble-300")
              }
              onClick={() => void openApp(a)}
            >
              <div className="flex-1 min-w-0">
                <div className="text-sm font-medium text-content dark:text-mortar-100 truncate">{a.name}</div>
                <div className="text-[10px] font-mono text-faint truncate">
                  {a.visible_capability ?? "any member"}
                </div>
              </div>
              <a
                aria-label="Open app in the portal"
                href={`/portal/${slug}/app/${a.slug}`}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="text-faint hover:text-accent p-1"
                title="Open app in the portal"
              >
                <ExternalLink size={13} />
              </a>
              <button
                aria-label="Delete app"
                type="button"
                onClick={(e) => { e.stopPropagation(); void remove(a); }}
                className="text-faint hover:text-ember-500 p-1"
                title="Delete app"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
          {apps.isError && <QueryError what="your apps" onRetry={() => void apps.refetch()} />}
          {apps.isSuccess && (apps.data?.items ?? []).length === 0 && (
            <div className="text-xs text-faint italic p-3">No apps yet. Create one.</div>
          )}
        </div>

        {/* Editor */}
        <div className="col-span-2">
          {!editing ? (
            <div className="text-sm text-faint italic p-6 text-center border border-dashed border-line dark:border-slate-700 rounded-lg">
              Select an app to edit, or create one.
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <input aria-label="App name"
                  value={editing.name}
                  onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                  className="text-lg font-semibold bg-transparent border-b border-line dark:border-slate-700 focus:outline-none focus:border-accent text-content dark:text-mortar-100 flex-1"
                />
                <a
                  href={`/portal/${slug}/app/${editing.slug}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-md border border-cobble-300 text-accent hover:bg-cobble-50 dark:hover:bg-cobble-900/20 text-sm font-medium px-3 py-1.5 whitespace-nowrap"
                  title="Open this app in the portal (new tab)"
                >
                  <ExternalLink size={14} /> Open app
                </a>
                <Link
                  to={`/configuration/devices?tab=screens&app=${editing.slug}`}
                  className="inline-flex items-center gap-1.5 rounded-md border border-cobble-300 text-accent hover:bg-cobble-50 dark:hover:bg-cobble-900/20 text-sm font-medium px-3 py-1.5 whitespace-nowrap"
                >
                  <Monitor size={14} aria-hidden /> Show on a screen
                </Link>
              </div>

              <label className="block">
                <span className="block text-[10px] uppercase tracking-widest text-faint mb-1">
                  Visible to
                </span>
                <select
                  value={editing.visible_capability ?? ""}
                  onChange={(e) => setEditing({ ...editing, visible_capability: e.target.value || null })}
                  className="w-full px-2 py-1 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900"
                >
                  <option value="">Any member</option>
                  {(grantable.data?.items ?? []).map((g) => (
                    <option key={g.action_id} value={g.action_id}>
                      members with: {g.label} ({g.action_id})
                    </option>
                  ))}
                </select>
              </label>

              {/* Who wrote this version, and the owner's tap for an assistant's custom code. */}
              <AppCodeNotice slug={slug} appSlug={editing.slug} app={editing} onChanged={() => void openApp(editing)} />

              {/* Look & feel — per-app theme so the members' app can look
                  like the builder's thing, not Cobblr. Shared with the
                  portal launcher's theme editor (components/ThemeEditor). */}
              <ThemeEditor
                theme={editing.theme}
                onChange={setTheme}
                helpText={`Restyles the app's content for members. Unset = ${productName()} default. Save, then open to preview.`}
              />

              {editing.pages.map((page, pi) => (
                <div key={pi} className="rounded-lg border border-line dark:border-slate-700 p-3 space-y-3">
                  <div className="flex items-center gap-2">
                    <input
                      aria-label="Page title"
                      value={page.title}
                      onChange={(e) => updatePage(pi, { title: e.target.value })}
                      className="text-sm font-medium bg-transparent border-b border-line dark:border-slate-700 focus:outline-none flex-1"
                    />
                    <button type="button" onClick={() => removePage(pi)} aria-label="Remove page" title="Remove page" className="text-faint hover:text-ember-500 p-1">
                      <Trash2 size={12} />
                    </button>
                  </div>
                  {page.blocks.map((block, bi) => (
                    <div key={bi} className="rounded border border-line dark:border-slate-800 bg-subtle/40 dark:bg-slate-800/40 p-2 flex items-start gap-2">
                      <div className="flex flex-col gap-0.5 pt-0.5">
                        <button type="button" onClick={() => moveBlock(pi, bi, -1)} aria-label="Move block up" title="Move block up" className="text-faint hover:text-accent"><ArrowUp size={11} /></button>
                        <button type="button" onClick={() => moveBlock(pi, bi, 1)} aria-label="Move block down" title="Move block down" className="text-faint hover:text-accent"><ArrowDown size={11} /></button>
                      </div>
                      <div className="flex-1 min-w-0">
                        <BlockEditor
                          block={block}
                          views={views.data?.items ?? []}
                          kinds={(kinds.data?.items ?? []).map((k) => k.id)}
                          onChange={(b) => updateBlock(pi, bi, b)}
                          slug={slug}
                          appSlug={editing.slug}
                          appTheme={editing.theme ?? null}
                          sources={appSources.data?.items ?? []}
                          page={pageFacts(editing.pages, pi)}
                        />
                      </div>
                      <button type="button" onClick={() => removeBlock(pi, bi)} aria-label="Remove block" title="Remove block" className="text-faint hover:text-ember-500 p-1">
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[10px] uppercase text-faint">add block:</span>
                    {BLOCK_TYPES.map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => addBlock(pi, t)}
                        className="text-[11px] px-2 py-0.5 rounded border border-line dark:border-slate-700 text-accent hover:bg-subtle dark:hover:bg-slate-800"
                      >
                        + {t}
                      </button>
                    ))}
                    {(appSources.data?.items ?? []).filter((src) => src.block).map((src) => (
                      <button
                        key={src.source}
                        type="button"
                        onClick={() => addBlock(pi, "source", src.source)}
                        title={src.block!.description}
                        className="text-[11px] px-2 py-0.5 rounded border border-line dark:border-slate-700 text-accent hover:bg-subtle dark:hover:bg-slate-800"
                      >
                        + {src.block!.label.toLowerCase()}
                      </button>
                    ))}
                  </div>
                </div>
              ))}

              <div className="flex items-center gap-2">
                <button type="button" onClick={addPage} className="text-xs text-accent hover:underline inline-flex items-center gap-1">
                  <Plus size={12} /> add page
                </button>
                <div className="flex-1" />
                <button
                  type="button"
                  onClick={() => void save()}
                  className="rounded-md bg-cobble-600 hover:bg-cobble-700 text-white text-sm font-medium px-4 py-1.5"
                >
                  Save app
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function defaultBlock(type: AuthorableType): AppBlock {
  switch (type) {
    case "markdown": return { type, body: "Text…" };
    case "view": return { type, view_id: "" };
    case "stat": return { type, view_id: "", agg: "count" };
    case "form": return { type, kind: "", mode: "create" };
    case "action": return { type, action_id: "" };
    case "record": return { type, kind: "", id_from: "route" };
    case "scan": return { type };
    case "custom": return { type, html: "<h3>My custom view</h3>\n<div id=\"out\">loading…</div>\n<script>\n// Reads are GET-only + capability/H2-scoped. Use a saved view's data:\n//   cobblr.get('/modules/core-views/views/<VIEW_ID>/data')\ncobblr.get('/modules/core-views/views').then(function(r){document.getElementById('out').textContent = (r.items||[]).length + ' saved views available';});\n</script>" };
  }
}

const SOURCE_OPTIONS: Record<string, Array<{ name: string; label: string; numeric?: boolean }>> = {
  farm: [{ name: "connection", label: "Only this connection (name or id)" }],
  history: [{ name: "days", label: "Days back (1 to 365)", numeric: true }, { name: "printer", label: "Only this printer (name or id)" }, { name: "limit", label: "Prints shown", numeric: true }],
  activity: [{ name: "module", label: "Only this module (e.g. digifab)" }, { name: "kind", label: "Only this kind (e.g. job)" }, { name: "limit", label: "Rows shown", numeric: true }],
  attention: [],
};

/** A block that shows a declared source: what it is, and the options its renderer takes. */
function SourceBlockEditor({ block, sources, onChange, inputCls }: { block: Extract<AppBlock, { type: "source" }>; sources: AppSourceListing[]; onChange: (b: AppBlock) => void; inputCls: string }) {
  const src = sources.find((s) => s.source === block.source);
  const fields = SOURCE_OPTIONS[src?.block?.renderer ?? ""] ?? [];
  const set = (name: string, value: string, numeric?: boolean) => {
    const next = { ...(block.options ?? {}) };
    if (value === "") delete next[name];
    else next[name] = numeric && Number.isFinite(Number(value)) ? Number(value) : value;
    onChange({ ...block, options: Object.keys(next).length ? next : undefined });
  };
  return (
    <div className="space-y-1">
      <div className="text-[11px] text-content dark:text-mortar-200">{src?.block?.label ?? block.source}</div>
      {src && !src.enabled && <div className="text-[10px] text-ember-600 dark:text-ember-400">{src.label} is not turned on in this workspace, so this block says so until it is.</div>}
      {!src && <div className="text-[10px] text-ember-600 dark:text-ember-400">This workspace does not offer "{block.source}".</div>}
      <input aria-label="Block title" value={block.title ?? ""} onChange={(e) => onChange({ ...block, title: e.target.value || undefined })} placeholder="Title (optional)" className={inputCls} />
      {fields.map((f) => (
        <input key={f.name} aria-label={f.label} value={String(block.options?.[f.name] ?? "")} onChange={(e) => set(f.name, e.target.value, f.numeric)} placeholder={f.label} className={inputCls} />
      ))}
    </div>
  );
}

function BlockEditor({
  block,
  views,
  kinds,
  onChange,
  slug,
  appSlug,
  appTheme,
  sources,
  page,
}: {
  page: AppPageFacts | null;
  sources: AppSourceListing[];
  block: AppBlock;
  views: { id: string; name: string; entity_kind: string }[];
  kinds: string[];
  onChange: (b: AppBlock) => void;
  slug: string;
  appSlug: string;
  appTheme: AppTheme | null;
}) {
  // B3 — live preview for custom blocks: the player's real sandbox, on
  // demand. previewNonce keys the iframe so "refresh" remounts it with the
  // CURRENT html (a per-keystroke remount would re-mint tokens + lose the
  // block's own state mid-typing).
  const [showPreview, setShowPreview] = useState(false);
  const [previewNonce, setPreviewNonce] = useState(0);
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const labelCls = "text-[10px] uppercase tracking-widest text-faint";
  const inputCls = "w-full px-2 py-1 text-xs border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900";
  const ViewSelect = ({ value, onPick }: { value: string; onPick: (v: string) => void }) => (
    <select aria-label="View" value={value} onChange={(e) => onPick(e.target.value)} className={inputCls}>
      <option value=""> - pick a view - </option>
      {views.map((v) => (<option key={v.id} value={v.id}>{v.name} ({v.entity_kind})</option>))}
    </select>
  );
  const KindSelect = ({ value, onPick }: { value: string; onPick: (v: string) => void }) => (
    <select aria-label="Kind" value={value} onChange={(e) => onPick(e.target.value)} className={inputCls}>
      <option value=""> - pick a kind - </option>
      {kinds.map((k) => (<option key={k} value={k}>{k}</option>))}
    </select>
  );
  return (
    <div className="space-y-1">
      <div className={labelCls}>{block.type}</div>
      {block.type === "markdown" && (
        <textarea aria-label="Markdown" value={block.body} onChange={(e) => onChange({ ...block, body: e.target.value })} rows={2} className={inputCls} />
      )}
      {block.type === "view" && (
        <ViewSelect value={block.view_id} onPick={(v) => onChange({ ...block, view_id: v })} />
      )}
      {block.type === "stat" && (
        <div className="flex gap-1">
          <ViewSelect value={block.view_id} onPick={(v) => onChange({ ...block, view_id: v })} />
          <select aria-label="Aggregate" value={block.agg} onChange={(e) => onChange({ ...block, agg: e.target.value as "count" | "sum" })} className={inputCls + " w-24"}>
            <option value="count">count</option>
            <option value="sum">sum</option>
          </select>
          {block.agg === "sum" && (
            <input value={block.field ?? ""} onChange={(e) => onChange({ ...block, field: e.target.value })} placeholder="field" className={inputCls + " w-28"} />
          )}
          {block.agg === "sum" && (
            <input
              value={block.times ?? ""}
              onChange={(e) => onChange({ ...block, times: e.target.value || undefined })}
              placeholder="× field (e.g. qty)"
              title="Multiply each row by this field before adding up, so a total counts every unit: price × qty"
              className={inputCls + " w-32"}
            />
          )}
        </div>
      )}
      {block.type === "form" && (
        <div className="space-y-1">
          <KindSelect value={block.kind} onPick={(v) => onChange({ ...block, kind: v })} />
          <select aria-label="What the form does" value={block.mode} onChange={(e) => onChange({ ...block, mode: e.target.value === "edit" ? "edit" : "create" })} className={inputCls}>
            <option value="create">Add a new record</option>
            <option value="edit">Change an existing record</option>
          </select>
        </div>
      )}
      {block.type === "action" && (
        <input value={block.action_id} onChange={(e) => onChange({ ...block, action_id: e.target.value })} placeholder="action_id (e.g. purchases:plan-order)" className={inputCls} />
      )}
      {block.type === "record" && (
        <KindSelect value={block.kind} onPick={(v) => onChange({ ...block, kind: v })} />
      )}
      {block.type === "scan" && <div className="text-[11px] text-faint italic">scanner link - no config</div>}
      {block.type === "source" && <SourceBlockEditor block={block} sources={sources} onChange={onChange} inputCls={inputCls} />}
      {block.type === "custom" && (
        <div className="space-y-1">
          <div className="text-[10px] text-faint">
            Custom HTML/JS - runs sandboxed. Read data with{" "}
            <code className="font-mono">cobblr.get('/modules/…')</code> (org-relative, GET-only,
            capability + H2 scoped).
          </div>
          <textarea aria-label="HTML"
            value={block.html}
            onChange={(e) => onChange({ ...block, html: e.target.value })}
            rows={6}
            className={inputCls + " font-mono text-[11px]"}
          />
          <label className="flex items-center gap-2 text-[11px] text-muted">
            Height
            <select
              value={String(block.height ?? "")}
              onChange={(e) => {
                const { height: _was, ...rest } = block;
                onChange(e.target.value === "" ? rest : { ...rest, height: e.target.value === "fill" ? "fill" : Number(e.target.value) });
              }}
              className={inputCls + " max-w-xs"}
            >
              <option value="">Standard (360 px)</option>
              <option value="fill">Fills the screen</option>
              {[...new Set([240, 480, 720, 1000, ...(typeof block.height === "number" ? [block.height] : [])])].sort((a, b) => a - b).map((px) => (
                <option key={px} value={px}>{px} px</option>
              ))}
            </select>
          </label>
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                setPreviewHtml(block.html);
                setShowPreview((v) => !v);
                setPreviewNonce((n) => n + 1);
              }}
              className="text-[11px] text-accent hover:underline"
            >
              {showPreview ? "▾ hide live preview" : "▸ live preview"}
            </button>
            {showPreview && (
              <button
                type="button"
                onClick={() => {
                  setPreviewHtml(block.html);
                  setPreviewNonce((n) => n + 1);
                }}
                className="text-[11px] text-faint hover:text-accent transition"
              >
                ↻ refresh with current code
              </button>
            )}
          </div>
          {showPreview && previewHtml !== null && (
            <div className="pt-1">
              {/* The REAL sandbox + bridge the player uses — reads are live
                  and scoped to YOUR capabilities, so what you see is what a
                  member with your access gets. Unsaved edits preview via the
                  refresh button; saving is still what ships them. */}
              <CustomBlock
                key={previewNonce}
                slug={slug}
                appSlug={appSlug}
                html={previewHtml}
                height={280}
                theme={appTheme}
                page={page}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
