// A table's "Import …" door: each dropped file becomes one of its records.
//
// A bundle declares it on a table (`file_intake`; Yarn's Patterns: every PDF is
// a pattern). The files go through the one intake every surface uses
// (<FileIntake>, core-files: plain files or a zip, deduped by their bytes,
// into the table's folder), and the lines it answers are handed to the
// table's file-intake route, which makes the records and attaches the files.
// So a pattern PDF is stored once, sits in the Files page's Patterns folder,
// and is the pattern's own file: two views of the same file, never two copies.
//
// The batch question (`ask`, e.g. Source) is asked once, before the drop, from
// the field's own choices. The report says what became of every file.
//
// An answer can carry a guide the bundle wrote (`guides`): Source: Ribblr
// shows how to get your patterns out of Ribblr, since the person importing
// them is exactly the person who has not yet.
import { useState } from "react";
import type { FileIntakeDecl } from "@cobblr/platform-contract";
import { FileIntake, type IntakeLine } from "./FileIntake";
import { withArticle } from "@cobblr/platform-contract/plural";
import { workspaceFetch } from "./acting-role";

const TOKEN_KEY = "cobblr.token";

/** A 3D file's type is rarely known to a browser's picker; its extension is. */
const EXTENSIONS: Record<string, string[]> = { "model/3mf": [".3mf"], "model/stl": [".stl"], "model/step": [".step", ".stp"], "model/obj": [".obj"] };

export interface TableFileIntakeResult {
  created: number;
  existing: number;
  skipped: number;
  failed: number;
  results: Array<{ filename: string; path: string; outcome: "created" | "existing" | "attached" | "skipped" | "failed"; record_id?: string; title?: string; reason?: string }>;
}

/** The field the batch question reads its words and choices from. */
export interface AskField {
  name: string;
  display_label: string;
  choices?: string[] | null;
}

/** "3 patterns made, 1 already here." The one sentence a batch ends with. */
export function intakeSummary(r: Pick<TableFileIntakeResult, "created" | "existing" | "skipped" | "failed">, noun: string, plural: string): string {
  const parts: string[] = [];
  if (r.created) parts.push(`${r.created} ${r.created === 1 ? noun : plural} made`);
  if (r.existing) parts.push(`${r.existing} already here`);
  if (r.skipped) parts.push(`${r.skipped} not ${r.skipped === 1 ? withArticle(noun) : plural}`);
  if (r.failed) parts.push(`${r.failed} could not be made`);
  if (!parts.length) return `No ${plural} in that.`;
  const s = parts.join(", ");
  return s.charAt(0).toUpperCase() + s.slice(1) + ".";
}

/** What Save from a link found on a page (the preview route's answer). */
export interface LinkPreviewView {
  url: string;
  site: string;
  readable: boolean;
  name: string | null;
  name_from_address: boolean;
  designer: string | null;
  license: string | null;
  description: string | null;
  images: string[];
  files: Array<{ url: string; filename: string; mime: string }>;
  files_allowed: boolean;
  notes: string[];
  guide: { title: string; steps: string[] } | null;
  existing_record_id: string | null;
}

interface LinkSavedView {
  created: boolean;
  title: string;
  kept: { images: number; files: number };
  skipped: Array<{ what: string; why: string }>;
  notes: string[];
  guide: { title: string; steps: string[] } | null;
}

/** "Saved Wall hook with 2 files and 3 pictures." One sentence for what a save did. */
export function linkSavedSummary(r: Pick<LinkSavedView, "created" | "title" | "kept">): string {
  const bits = [r.kept.files ? `${r.kept.files} ${r.kept.files === 1 ? "file" : "files"}` : null, r.kept.images ? `${r.kept.images} ${r.kept.images === 1 ? "picture" : "pictures"}` : null].filter(Boolean);
  return `${r.created ? "Saved" : "Already saved:"} ${r.title}${bits.length ? ` with ${bits.join(" and ")}` : ""}.`;
}

/** The tail of a picture's address, enough to tell two apart. */
function pictureLabel(u: string): string {
  try {
    const p = new URL(u);
    return `${p.hostname}${p.pathname.length > 30 ? `…${p.pathname.slice(-24)}` : p.pathname}`;
  } catch {
    return u.slice(0, 40);
  }
}

function GuideBox({ guide }: { guide: { title: string; steps: string[] } }) {
  return (
    <details open className="rounded border border-line dark:border-slate-700 bg-subtle/40 dark:bg-slate-800/40 px-3 py-2 text-sm" data-testid="link-intake-guide">
      <summary className="cursor-pointer font-medium text-content dark:text-mortar-100">{guide.title}</summary>
      <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-content dark:text-mortar-200">
        {guide.steps.map((st) => (
          <li key={st}>{st}</li>
        ))}
      </ol>
    </details>
  );
}

/** Save from a link: paste a page address, see what it offers, keep what you tick. */
function LinkIntake({ orgSlug, instance, label, token, onSaved }: { orgSlug: string; instance: string; label: string; token: () => string | null | undefined; onSaved?: () => void }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState<"look" | "save" | null>(null);
  const [preview, setPreview] = useState<LinkPreviewView | null>(null);
  const [name, setName] = useState("");
  const [dropImages, setDropImages] = useState<Set<string>>(new Set());
  const [dropFiles, setDropFiles] = useState<Set<string>>(new Set());
  const [saved, setSaved] = useState<LinkSavedView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const base = `/api/v1/orgs/${encodeURIComponent(orgSlug)}/instances/${encodeURIComponent(instance)}/link`;
  const call = async (path: string, body: unknown) => {
    const t = token();
    return workspaceFetch(`${base}/${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(t ? { Authorization: `Bearer ${t}` } : {}) }, body: JSON.stringify(body) });
  };
  const reset = () => {
    setPreview(null);
    setSaved(null);
    setError(null);
    setDropImages(new Set());
    setDropFiles(new Set());
  };

  async function look() {
    reset();
    setBusy("look");
    try {
      const res = await call("preview", { url });
      const body = (await res.json().catch(() => null)) as (LinkPreviewView & { error?: { message?: string } }) | null;
      if (!res.ok || !body || (body as { error?: unknown }).error) setError(body?.error?.message ?? `That page could not be looked at (HTTP ${res.status}).`);
      else {
        setPreview(body);
        setName(body.name ?? "");
      }
    } catch {
      setError("The connection was interrupted. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (!preview) return;
    setBusy("save");
    setError(null);
    try {
      const res = await call("save", {
        url: preview.url,
        name: name.trim() || undefined,
        keep_images: preview.images.filter((u) => !dropImages.has(u)),
        keep_files: preview.files.map((f) => f.url).filter((u) => !dropFiles.has(u)),
      });
      const body = (await res.json().catch(() => null)) as (LinkSavedView & { error?: { message?: string } }) | null;
      if (!res.ok || !body || (body as { error?: unknown }).error) setError(body?.error?.message ?? `It could not be saved (HTTP ${res.status}).`);
      else {
        setSaved(body);
        setPreview(null);
        setUrl("");
        onSaved?.();
      }
    } catch {
      setError("The connection was interrupted. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const toggle = (set: Set<string>, put: (s: Set<string>) => void, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    put(next);
  };

  return (
    <div className="space-y-2" data-testid="link-intake">
      {!open ? (
        <button type="button" className="rounded border border-line dark:border-slate-700 text-content dark:text-mortar-200 hover:bg-subtle dark:hover:bg-slate-800 text-xs px-3 py-1.5 transition disabled:opacity-50" onClick={() => setOpen(true)}>
          {label}
        </button>
      ) : (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim() && !busy) void look();
          }}
        >
          <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Paste a page address" aria-label="Page address" className="input !py-1 !text-sm min-w-[16rem] flex-1" autoFocus />
          <button type="submit" className="rounded border border-line dark:border-slate-700 text-content dark:text-mortar-200 hover:bg-subtle dark:hover:bg-slate-800 text-xs px-3 py-1.5 transition disabled:opacity-50" disabled={!url.trim() || busy !== null}>
            {busy === "look" ? "Looking…" : "Look"}
          </button>
          <button type="button" className="text-xs text-muted hover:text-accent" onClick={() => { setOpen(false); reset(); }}>
            Close
          </button>
        </form>
      )}
      {error && (
        <div role="alert" className="rounded border border-line dark:border-slate-700 px-3 py-2 text-sm" data-testid="link-intake-error">
          {error}
        </div>
      )}
      {preview && (
        <div className="space-y-2 rounded border border-line dark:border-slate-700 px-3 py-2 text-sm" data-testid="link-intake-preview">
          {preview.existing_record_id && <div className="font-medium">This link is already saved here; saving again makes nothing new.</div>}
          <label className="flex items-center gap-2">
            <span className="text-muted">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" className="input !py-1 !text-sm flex-1" />
          </label>
          {preview.name_from_address && <div className="text-xs text-muted">Nothing on the page named it, so this is from the address.</div>}
          <div className="text-xs text-muted">
            {[preview.designer ? `by ${preview.designer}` : null, preview.license ? `License: ${preview.license}` : null, preview.site].filter(Boolean).join(" · ")}
          </div>
          {preview.description && <div className="line-clamp-3 text-muted">{preview.description}</div>}
          {preview.images.length > 0 && (
            <ul className="space-y-1" data-testid="link-intake-images">
              {preview.images.map((u, i) => (
                <li key={u}>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={!dropImages.has(u)} onChange={() => toggle(dropImages, setDropImages, u)} aria-label={`Keep picture ${i + 1}`} />
                    Picture {i + 1} <span className="text-xs text-muted">{pictureLabel(u)}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
          {preview.files.length > 0 && (
            <ul className="space-y-1" data-testid="link-intake-files">
              {preview.files.map((f) => (
                <li key={f.url}>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={!dropFiles.has(f.url)} onChange={() => toggle(dropFiles, setDropFiles, f.url)} aria-label={`Keep ${f.filename}`} />
                    {f.filename}
                  </label>
                </li>
              ))}
            </ul>
          )}
          {preview.notes.map((n) => (
            <div key={n} className="text-sm" data-testid="link-intake-note">
              {n}
            </div>
          ))}
          {preview.guide && <GuideBox guide={preview.guide} />}
          <button type="button" className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-white disabled:opacity-50" disabled={busy !== null || !name.trim()} onClick={() => void save()}>
            {busy === "save" ? "Saving…" : preview.existing_record_id ? "Save again" : "Save"}
          </button>
        </div>
      )}
      {saved && (
        <div role="status" className="rounded border border-line dark:border-slate-700 px-3 py-2 text-sm" data-testid="link-intake-saved">
          <div className="font-medium">{linkSavedSummary(saved)}</div>
          {saved.notes.map((n) => (
            <div key={n} className="text-xs text-muted">
              {n}
            </div>
          ))}
          {saved.skipped.map((k) => (
            <div key={k.what} className="text-xs text-muted">
              Not kept: {k.what.length > 60 ? `${k.what.slice(0, 57)}…` : k.what} ({k.why})
            </div>
          ))}
          {saved.guide && <GuideBox guide={saved.guide} />}
        </div>
      )}
    </div>
  );
}

export function TableFileIntake({
  orgSlug,
  instance,
  decl,
  askFields,
  noun,
  plural,
  getToken,
  onDone,
}: {
  orgSlug: string;
  instance: string;
  decl: FileIntakeDecl;
  /** Field definitions for `decl.ask`, for the batch question's words. */
  askFields: AskField[];
  noun: string;
  plural: string;
  getToken?: () => string | null | undefined;
  onDone?: (r: TableFileIntakeResult) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  // A drop can answer in more than one batch (loose files, then a zip), so
  // the report adds up until it is dismissed rather than showing the last one.
  const [tally, setTally] = useState<{ created: number; existing: number; skipped: number; failed: number; lines: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const token = () => (getToken ? getToken() : (() => {
    try {
      return localStorage.getItem(TOKEN_KEY);
    } catch {
      return null;
    }
  })());
  const asked = (decl.ask ?? []).map((n) => askFields.find((f) => f.name === n)).filter((f): f is AskField => !!f);
  const guides = (decl.guides ?? []).filter((g) => values[g.when.field] === g.when.equals);

  async function makeRecords(lines: IntakeLine[]) {
    const t = token();
    const res = await workspaceFetch(`/api/v1/orgs/${encodeURIComponent(orgSlug)}/instances/${encodeURIComponent(instance)}/file-intake`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(t ? { Authorization: `Bearer ${t}` } : {}) },
      body: JSON.stringify({ lines, values }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      setError(err?.error?.message ?? `The files are in Files, but no ${plural} were made (HTTP ${res.status}).`);
      return;
    }
    const r = (await res.json()) as TableFileIntakeResult;
    const failed = r.results.filter((x) => x.outcome === "failed").map((x) => `${x.path}: ${x.reason ?? "could not be made"}`);
    setTally((t) => ({
      created: (t?.created ?? 0) + r.created,
      existing: (t?.existing ?? 0) + r.existing,
      skipped: (t?.skipped ?? 0) + r.skipped,
      failed: (t?.failed ?? 0) + r.failed,
      lines: [...(t?.lines ?? []), ...failed],
    }));
    onDone?.(r);
  }

  return (
    <div className="space-y-2" data-testid="table-file-intake">
      <div className="flex flex-wrap items-center gap-2">
        {asked.map((f) => (
          <label key={f.name} className="flex items-center gap-1.5 text-sm text-muted">
            {f.display_label}
            {f.choices?.length ? (
              <select
                value={values[f.name] ?? ""}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                className="input !py-1 !text-sm"
                aria-label={f.display_label}
              >
                <option value="">(not set)</option>
                {f.choices.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            ) : (
              <input
                value={values[f.name] ?? ""}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
                className="input !py-1 !text-sm !w-40"
                aria-label={f.display_label}
              />
            )}
          </label>
        ))}
        <FileIntake
          orgSlug={orgSlug}
          getToken={getToken}
          folderPath={decl.folder ?? null}
          label={decl.label ?? `Import ${plural}`}
          accept={[...decl.accept, ...(decl.companions ?? []).flatMap((c) => c.accept), ...decl.accept.flatMap((m) => EXTENSIONS[m] ?? []), ".zip", "application/zip"].join(",")}
          where={decl.folder ? `in ${decl.folder}` : undefined}
          onResults={(lines) => void makeRecords(lines)}
        />
      </div>
      {decl.from_link && (
        <LinkIntake orgSlug={orgSlug} instance={instance} label={decl.from_link.label ?? "Save from a link"} token={token} onSaved={() => onDone?.({ created: 1, existing: 0, skipped: 0, failed: 0, results: [] })} />
      )}
      {guides.map((g) => (
        <details
          key={`${g.when.field}:${g.when.equals}`}
          open
          className="rounded border border-line dark:border-slate-700 bg-subtle/40 dark:bg-slate-800/40 px-3 py-2 text-sm"
          data-testid="table-file-intake-guide"
        >
          <summary className="cursor-pointer font-medium text-content dark:text-mortar-100">{g.title}</summary>
          <ol className="mt-1.5 list-decimal space-y-1 pl-5 text-content dark:text-mortar-200">
            {g.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </details>
      ))}
      {(tally || error) && (
        <div role="status" className="rounded border border-line dark:border-slate-700 px-3 py-2 text-sm" data-testid="table-file-intake-summary">
          <div className="flex items-start gap-2">
            <span className="flex-1 font-medium text-content dark:text-mortar-100">{error ?? (tally ? intakeSummary(tally, noun, plural) : "")}</span>
            <button
              type="button"
              onClick={() => {
                setTally(null);
                setError(null);
              }}
              className="text-xs text-muted hover:text-accent"
            >
              Dismiss
            </button>
          </div>
          {tally?.lines.map((l) => (
            <div key={l} className="text-xs text-muted">
              {l}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
