import { RecordFormModal, editOf, QueryError, CreateDraftNote, useCreateDraft, RecordGone, isRecordGone } from "@cobblr/platform-web";
// knowledge UI — the host mounts <KnowledgeUI /> at /knowledge. A list of
// entries (bordered cards) with a create/edit MODAL that uses the shared
// Markdown editor (KB phase 1). Modals for detail/edit, toasts for feedback,
// useConfirm for destructive deletes — house conventions.

import { useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ContributedDetailPanels,
  useRecordInPath,
  CustomFieldsPanel,
  Markdown,
  MarkdownEditor,
  QrCode,
  stripMarkdown,
  useImageSrc,
  useToast,
  useConfirm,
  usePageTitle,
  EntityPhoto,
  SearchInput,
  usePhotoPick,
  Lightbox,
  useCan,
} from "@cobblr/platform-web";
import { BookOpen, FileLock2, Plus, Pin, PinOff, Trash2, ImagePlus, X } from "lucide-react";
import { KnowledgeApi, type Entry, type EntryInput, KnowledgeApiError } from "./api.js";
import { textHas } from "@cobblr/platform-contract/search-text";
import { errorSentence } from "@cobblr/platform-web";
import { DocumentSheet, RevisionSheet } from "./Document.js";
import { Badge, DocBadge, useAct } from "./shared.js";

export { DocumentsPanel } from "./DocumentsPanel.js";

export const navItems = [{ label: "Knowledge Base", path: "/knowledge", icon: BookOpen }];

const KINDS = ["note", "reference", "SOP", "work instruction", "spec", "safety data sheet", "prompt", "paper"];

interface Props {
  orgSlug: string;
  getToken: () => string | null;
}

export function KnowledgeUI({ orgSlug, getToken }: Props) {
  usePageTitle("Knowledge Base");
  const api = useMemo(() => new KnowledgeApi(orgSlug, getToken), [orgSlug, getToken]);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();

  const [q, setQ] = useState("");
  const [kindFilter, setKindFilter] = useState<string | null>(null);
  const [only, setOnly] = useState<"controlled" | "to-read" | null>(null);
  const key = ["knowledge", orgSlug];
  const entries = useQuery({ queryKey: key, queryFn: () => api.listEntries() });

  // An entry's address (/knowledge/<id>) opens it; a new one is local until saved.
  const [entryId, setEntryId] = useRecordInPath("knowledge", { reserved: ["revisions"] });
  const [revisionId, setRevisionId] = useRecordInPath("knowledge", { sub: "revisions" });
  const waiting = useQuery({ queryKey: ["knowledge-to-read", orgSlug], queryFn: () => api.toRead(), enabled: (entries.data?.items ?? []).some((e) => e.controlled) });
  const toRead = new Set((waiting.data?.items ?? []).map((e) => e.id));
  const [creatingNew, setCreatingNew] = useState(false);
  const listedEntry = entryId ? entries.data?.items.find((e) => e.id === entryId) : undefined;
  const addressed = useQuery({
    queryKey: ["knowledge-entry", orgSlug, entryId],
    queryFn: () => api.getEntry(entryId!),
    enabled: !!entryId && !!entries.data && !listedEntry,
  });
  // An entry deleted elsewhere while it is open stays open, with what was typed,
  // under a line that says who deleted it and the way back (#4115).
  const goneHere = !!entryId && isRecordGone(addressed.error);
  const lastOpen = useRef<Entry | null>(null);
  const found = listedEntry ?? addressed.data ?? null;
  if (found) lastOpen.current = found;
  const openEntry = found ?? (goneHere && lastOpen.current?.id === entryId ? lastOpen.current : null);
  const editing: Entry | "new" | null = creatingNew ? "new" : openEntry;
  const setEditing = (v: Entry | "new" | null) => {
    setCreatingNew(v === "new");
    setEntryId(v && v !== "new" ? v.id : null);
  };

  const del = useMutation({
    mutationFn: (id: string) => api.deleteEntry(id),
    onSuccess: () => {
      toast.success("Entry deleted");
      void qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const togglePin = useMutation({
    mutationFn: (e: Entry) => api.updateEntry(e.id, editOf(e, { pinned: !e.pinned })),
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
    onError: (e) => toast.error(errorSentence(e)),
  });

  // The categories the form offers, and any other one an entry already has: the
  // API and the assistant can write any word, and a category with no chip could
  // not be filtered to.
  const kinds = [...new Set([...KINDS, ...(entries.data?.items ?? []).flatMap((e) => (e.kind ? [e.kind] : []))])];
  const items = (entries.data?.items ?? []).filter((e) => {
    if (kindFilter && e.kind !== kindFilter) return false;
    if (only === "controlled" && !e.controlled) return false;
    if (only === "to-read" && !toRead.has(e.id)) return false;
    if (q.trim()) {
      if (!textHas(`${e.title} ${e.body ?? ""} ${e.code ?? ""}`, q)) return false;
    }
    return true;
  });

  return (
    <div className="space-y-4 max-w-4xl">
      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line dark:border-slate-700 pb-3">
        <h1 className="font-display text-2xl font-extrabold text-content dark:text-mortar-100 page-title">
          knowledge base
        </h1>
        <button
          type="button"
          onClick={() => setEditing("new")}
          className="inline-flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-xs rounded bg-cobble-600 text-white hover:bg-cobble-700"
        >
          <Plus size={14} /> New entry
        </button>
      </div>

      {/* Search + category filter chips (in-vault organisation) */}
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput value={q} onChange={setQ} placeholder="Search entries…" wrapperClassName="w-full flex-1 basis-48 min-w-0" />
        <div className="flex flex-wrap gap-1">
          <Chip active={kindFilter === null} onClick={() => setKindFilter(null)}>
            All
          </Chip>
          {kinds.map((k) => (
            <Chip key={k} active={kindFilter === k} onClick={() => setKindFilter(k)}>
              {k}
            </Chip>
          ))}
          {(entries.data?.items ?? []).some((e) => e.controlled) && (
            <Chip active={only === "controlled"} onClick={() => setOnly(only === "controlled" ? null : "controlled")}>
              Controlled
            </Chip>
          )}
          {(toRead.size > 0 || only === "to-read") && (
            <Chip active={only === "to-read"} onClick={() => setOnly(only === "to-read" ? null : "to-read")}>
              For you to read ({toRead.size})
            </Chip>
          )}
        </div>
      </div>

      {entries.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {addressed.isError && (
        <div role="alert" className="rounded-lg border border-line dark:border-slate-700 p-3 text-sm text-muted">
          That entry is not here any more. It may have been deleted.
        </div>
      )}
      {entries.isError && <QueryError what="entries" onRetry={() => void entries.refetch()} />}
      {entries.isSuccess && items.length === 0 && (
        <div className="rounded-lg border border-dashed border-line dark:border-slate-700 p-6 text-center text-sm text-muted italic">
          {q || kindFilter || only ? "No entries match." : "No entries yet. Capture a note, an SOP, a reference, a prompt."}
        </div>
      )}

      <div className="space-y-2">
        {items.map((e) => (
          <div
            key={e.id}
            className="rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900/40 hover:border-accent transition"
          >
            <div className="flex items-start gap-3 p-3">
              <button disabled={togglePin.isPending}
                aria-label={e.pinned ? "Unpin" : "Pin to Quick Access"}
                type="button"
                title={e.pinned ? "Unpin" : "Pin to Quick Access"}
                onClick={() => togglePin.mutate(e)}
                className={"mt-0.5 shrink-0 " + (e.pinned ? "text-accent" : "text-faint hover:text-content")}
              >
                {e.pinned ? <Pin size={16} /> : <PinOff size={16} />}
              </button>
              <EntryThumb path={e.image_path} />
              <button type="button" onClick={() => setEditing(e)} className="flex-1 text-left min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-content dark:text-mortar-100 truncate">{e.title}</span>
                  {e.kind && (
                    <span className="shrink-0 rounded-full bg-subtle dark:bg-slate-800 px-2 py-0.5 text-[10px] uppercase tracking-wide text-muted">
                      {e.kind}
                    </span>
                  )}
                  {e.controlled && <DocBadge status={e.doc_status} rev={e.rev} />}
                  {toRead.has(e.id) && <Badge tone="wait">Read it</Badge>}
                </div>
                {e.body && (
                  <p className="mt-0.5 text-xs text-muted line-clamp-1">{stripMarkdown(e.body)}</p>
                )}
              </button>
              {!e.controlled && <button disabled={del.isPending}
                aria-label="Delete"
                type="button"
                title="Delete"
                onClick={async () => {
                  if (await confirm({ title: "Delete entry?", message: e.title, confirmLabel: "Delete", destructive: true }))
                    del.mutate(e.id);
                }}
                className="mt-0.5 shrink-0 text-faint hover:text-ember-500"
              >
                <Trash2 size={15} />
              </button>}
            </div>
          </div>
        ))}
      </div>

      {revisionId && <RevisionSheet key={revisionId} api={api} slug={orgSlug} id={revisionId} onClose={() => setRevisionId(null)} />}
      {editing && editing !== "new" && editing.controlled && (
        <DocumentSheet
          key={editing.id}
          api={api}
          slug={orgSlug}
          entry={editing}
          kinds={KINDS}
          gone={goneHere ? <RecordGone slug={orgSlug} getToken={getToken} kind="knowledge:entry" id={entryId!} noun="entry" /> : null}
          onClose={() => setEditing(null)}
        />
      )}
      {editing && (editing === "new" || !editing.controlled) && (
        <EntryEditor
          getToken={getToken}
          key={editing === "new" ? "new" : editing.id}
          api={api}
          orgSlug={orgSlug}
          entry={editing === "new" ? null : editing}
          gone={goneHere && editing !== "new" ? <RecordGone slug={orgSlug} getToken={getToken} kind="knowledge:entry" id={entryId!} noun="entry" /> : null}
          onClose={() => setEditing(null)}
          onChanged={() => void qc.invalidateQueries({ queryKey: key })}
          onSaved={(saved) => {
            // A new controlled document opens on its draft: sending it for approval is the next thing.
            setCreatingNew(false);
            setEntryId(saved?.controlled ? saved.id : null);
            void qc.invalidateQueries({ queryKey: key });
          }}
        />
      )}
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        "rounded-full px-2.5 py-1 text-[11px] font-medium border transition " +
        (active
          ? "border-accent bg-accent/10 text-accent"
          : "border-line dark:border-slate-700 text-muted hover:text-content")
      }
    >
      {children}
    </button>
  );
}

function EntryThumb({ path }: { path: string | null }) {
  if (!path) return null;
  return (
    <EntityPhoto
      src={path}
      alt=""
      size={36}
      className="mt-0.5 rounded border border-line dark:border-slate-700"
    />
  );
}

function EntryEditor({
  api,
  entry: shown,
  orgSlug,
  gone,
  onClose,
  onChanged,
  onSaved,
  getToken,
}: {
  api: KnowledgeApi;
  entry: Entry | null;
  orgSlug: string;
  /** What to say when the entry was deleted while open. */
  gone?: ReactNode;
  onClose: () => void;
  onChanged: () => void;
  onSaved: (saved?: Entry) => void;
  getToken?: () => string | null;
}) {
  const toast = useToast();
  // The entry as this form opened, held still. The list behind it refreshes (a
  // tab regaining focus is enough), and judging the form against the newer copy
  // read a title saved in another tab as this form's own change: Save put the
  // old one back and said Saved.
  const [entry, setOpened] = useState(shown);
  const [title, setTitle] = useState(entry?.title ?? "");
  const [kind, setKind] = useState(entry?.kind ?? "");
  const kindChoices = entry?.kind && !KINDS.includes(entry.kind) ? [entry.kind, ...KINDS] : KINDS;
  const [code, setCode] = useState(entry?.code ?? "");
  const [pinned, setPinned] = useState(entry?.pinned ?? false);
  const [body, setBody] = useState(entry?.body ?? "");
  // A new entry's words, written before a reload or a stray close, come back
  // per workspace and person until it is created (#4115, useCreateDraft). An
  // entry being edited holds its own words.
  const draft = useCreateDraft({
    form: "knowledge:new-entry",
    slug: orgSlug,
    token: getToken?.() ?? null,
    open: !entry,
    values: { title, kind, code, body },
    empty: { title: "", kind: "", code: "", body: "" },
    restore: (v) => {
      setTitle(String(v.title ?? ""));
      setKind(String(v.kind ?? ""));
      setCode(String(v.code ?? ""));
      setBody(String(v.body ?? ""));
    },
  });
  const [controlled, setControlled] = useState(false);
  const mayControl = useCan("knowledge:control-document");
  const confirm = useConfirm();
  const act = useAct();
  const control = useMutation({
    mutationFn: (inUse: boolean) => act("knowledge:control-document", { kind: "knowledge:entry", id: entry!.id }, { in_use: inUse }),
    onSuccess: (said) => {
      toast.success(said);
      onChanged();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const [preview, setPreview] = useState(false);
  const [imagePath, setImagePath] = useState(entry?.image_path ?? null);
  const imageSrc = useImageSrc(imagePath);
  const [viewingImage, setViewingImage] = useState(false);

  const uploadImage = useMutation({
    mutationFn: (file: File) => {
      if (!entry) throw new KnowledgeApiError(0, "no_entry", "Save the entry first, then add an image.");
      return api.uploadImage(entry.id, file);
    },
    onSuccess: (r) => {
      // Stored the moment it uploads, so it is part of what this form opened on:
      // Remove then Save has to mean removing it.
      setImagePath(r.image_path);
      setOpened((o) => (o ? { ...o, image_path: r.image_path } : o));
      onChanged();
      toast.success("Image added");
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  // A screenshot, not a photo of something in front of you: the file picker.
  const imagePick = usePhotoPick((files) => files[0] && uploadImage.mutate(files[0]), { camera: false, label: "Add an image" });

  // A field a bundle or a person adds to entries saves on its own, as it is
  // edited, like every other sheet's; Save is for the entry's text above.
  const [fields, setFields] = useState<Record<string, unknown>>(entry?.metadata ?? {});
  const setField = useMutation({
    mutationFn: (m: Record<string, unknown>) => api.updateEntry(entry!.id, editOf(entry, { metadata: m })),
    onSuccess: (e) => setFields(e.metadata ?? {}),
    onError: (e) => toast.error(errorSentence(e)),
  });

  const save = useMutation({
    mutationFn: () => {
      const input: EntryInput = {
        title: title.trim(),
        body: body || null,
        kind: kind || null,
        code: code || null,
        pinned,
        image_path: imagePath,
      };
      if (!entry) return api.createEntry(controlled ? { ...input, controlled } : input);
      // Only what this editor changed, with what it was: a title saved in
      // another tab stands, or this save says it changed (#7980, #7925).
      const edit = editOf(entry, input);
      return Object.keys(edit.body).length ? api.updateEntry(entry.id, edit) : Promise.resolve(entry);
    },
    onSuccess: (saved) => {
      draft.clear();
      toast.success(entry ? "Saved" : "Entry created");
      onSaved(entry ? undefined : saved);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  return (
    <RecordFormModal open onClose={onClose} title={entry ? "Edit entry" : "New entry"}>
      <div className="space-y-3">
        <CreateDraftNote draft={draft} />
        {gone}
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Title"
          className="input w-full text-lg font-medium"
          autoFocus
        />
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Category" value={kind} onChange={(e) => setKind(e.target.value)} className="input">
            <option value=""> - category - </option>
            {kindChoices.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-1.5 text-sm text-content dark:text-mortar-200 cursor-pointer">
            <input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} className="accent-cobble-500" />
            <Pin size={13} /> Pin
          </label>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="code (optional)"
            className="input w-32"
          />
          {code.trim() && (
            <div className="flex items-center gap-2" title="Scannable QR of this code">
              <QrCode value={code.trim()} size={56} />
            </div>
          )}
        </div>

        {/* Image — e.g. a scanner CONFIG-barcode screenshot (store it, don't
            regenerate — exact Code-128 must be scanned from the image). */}
        <div>
          <span className="text-[10px] uppercase tracking-widest text-faint">Image</span>
          {imageSrc ? (
            <div className="mt-1 relative inline-block">
              {/* A barcode on screen scans better big: a tap opens it in the shared viewer. */}
              <button type="button" onClick={() => setViewingImage(true)} aria-label="Open the image" className="block cursor-zoom-in">
                {/* photo-frame: a stored config-barcode screenshot, scanned from the screen, so it keeps its own shape */}
                <img
                  src={imageSrc}
                  alt="entry"
                  className="max-h-48 rounded border border-line dark:border-slate-700"
                />
              </button>
              {viewingImage && <Lightbox items={[{ key: "entry", caption: "Entry image", src: imageSrc }]} index={0} onClose={() => setViewingImage(false)} />}
              <button
                aria-label="Remove image"
                type="button"
                title="Remove image"
                onClick={() => setImagePath(null)}
                className="absolute -top-2 -right-2 grid h-6 w-6 place-items-center rounded-full border border-line dark:border-slate-600 bg-surface dark:bg-slate-800 text-muted hover:text-ember-500"
              >
                <X size={13} />
              </button>
            </div>
          ) : entry ? (
            <>
              <button type="button" onClick={imagePick.pick} className="mt-1 flex cursor-pointer items-center gap-2 text-sm text-accent hover:underline">
                <ImagePlus size={15} />
                {uploadImage.isPending ? "Uploading…" : "Add an image (e.g. a barcode screenshot)"}
              </button>
              {imagePick.input}
            </>
          ) : (
            <p className="mt-1 text-xs text-faint">Save the entry first, then add an image.</p>
          )}
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[10px] uppercase tracking-widest text-faint">Body</span>
            {entry && (
              <button
                type="button"
                onClick={() => setPreview((p) => !p)}
                className="text-[11px] text-accent hover:underline"
              >
                {preview ? "Edit" : "Preview"}
              </button>
            )}
          </div>
          {preview ? (
            <div className="rounded-md border border-line dark:border-slate-700 px-3 py-2 min-h-[10rem]">
              {body.trim() ? <Markdown>{body}</Markdown> : <span className="text-sm text-faint">Empty.</span>}
            </div>
          ) : (
            <MarkdownEditor value={body} onChange={setBody} minRows={10} ariaLabel="Entry body" />
          )}
        </div>

        {!entry && (
          <label className="flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-200">
            <input type="checkbox" className="accent-cobble-500" checked={controlled} onChange={(e) => setControlled(e.target.checked)} />
            Keep it under revision control: nobody works to it until it is approved
          </label>
        )}
        {entry && !gone && mayControl && (
          <button
            type="button"
            disabled={control.isPending}
            onClick={async () => {
              if (await confirm({ title: "Put it under revision control?", message: "Its saved text is released as revision A and stays in use. From then on it changes only through a revision somebody approves.", confirmLabel: "Put under control" })) control.mutate(true);
            }}
            className="inline-flex min-h-11 items-center gap-1.5 text-sm text-accent hover:underline disabled:opacity-50"
          >
            <FileLock2 size={15} /> Put under revision control
          </button>
        )}

        {/* Only once the entry EXISTS. There is nothing to tag or talk about
            while it is still being typed, and a conversation attached to a
            record that may never be saved would have nowhere to live. */}
        {entry && (
          <CustomFieldsPanel entityKind="knowledge:entry" entityId={entry.id} values={fields} onCommit={(name, value) => setField.mutate({ [name]: value })} />
        )}
        {entry && (
          <ContributedDetailPanels
            target="knowledge:entry"
            ctx={{ slug: orgSlug, entityId: entry.id, entityTitle: entry.title }}
          />
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="px-3 py-1.5 text-sm rounded border border-line dark:border-slate-600 text-muted">
            Cancel
          </button>
          <button
            type="button"
            disabled={!title.trim() || save.isPending}
            onClick={() => save.mutate()}
            className="px-3 py-1.5 text-sm rounded bg-cobble-600 text-white hover:bg-cobble-700 disabled:opacity-50"
          >
            {save.isPending ? "Saving…" : entry ? "Save" : "Create"}
          </button>
        </div>
      </div>
    </RecordFormModal>
  );
}

export default KnowledgeUI;
