// The next revision, while it is a draft.
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { editOf, errorSentence, FieldPack, fieldNeed, MarkdownEditor, useImageSrc, usePhotoPick, useToast } from "@cobblr/platform-web";
import { ImagePlus, X } from "lucide-react";
import type { KnowledgeApi, Revision, RevisionInput } from "./api.js";
import { button, heading, primary, refresh } from "./shared.js";

export function DraftEditor({ api, slug, draft: shown, today, onDone }: { api: KnowledgeApi; slug: string; draft: Revision; today: string; onDone: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  // As this form opened it, held still while the document behind it refreshes.
  const [draft, setOpened] = useState(shown);
  const [rev, setRev] = useState(draft.rev);
  const [title, setTitle] = useState(draft.title);
  const [body, setBody] = useState(draft.body ?? "");
  const [notes, setNotes] = useState(draft.change_notes ?? "");
  const [from, setFrom] = useState(draft.effective_date ?? "");
  const [readAgain, setReadAgain] = useState(draft.read_again);
  const [image, setImage] = useState(draft.image_path);
  const src = useImageSrc(image);

  const upload = useMutation({
    mutationFn: (f: File) => api.uploadImage(draft.entry_id, f),
    onSuccess: (r) => {
      setImage(r.image_path);
      setOpened((o) => ({ ...o, image_path: r.image_path }));
      void refresh(qc, slug);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const pick = usePhotoPick((files) => files[0] && upload.mutate(files[0]), { camera: false, label: "Add an image" });
  const save = useMutation({
    mutationFn: async () => {
      const next: RevisionInput = { rev: rev.trim(), title: title.trim(), body: body || null, change_notes: notes || null, effective_date: from || null, read_again: readAgain, image_path: image };
      const edit = editOf(draft, next);
      if (Object.keys(edit.body).length) await api.updateRevision(draft.id, edit);
    },
    onSuccess: async () => {
      await refresh(qc, slug);
      toast.success("Draft saved");
      onDone();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const label = "block space-y-1 text-sm";
  return (
    <div className="space-y-3">
      <FieldPack
        items={[
          { need: fieldNeed("title", { control: "text", label: "Title", valueLength: draft.title.length }), node: <label className={label}><span className="block text-muted">Title</span><input className="input w-full" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} /></label> },
          { need: fieldNeed("rev", { control: "text", label: "Revision" }), node: <label className={label}><span className="block text-muted">Revision</span><input className="input w-full" value={rev} maxLength={20} onChange={(e) => setRev(e.target.value)} /></label> },
          { need: fieldNeed("effective_date", { control: "date", label: "In use from" }), node: <label className={label}><span className="block text-muted">In use from (once approved)</span><input type="date" className="input w-full" min={today} value={from} onChange={(e) => setFrom(e.target.value)} /></label> },
        ]}
      />
      <div>
        <span className={heading}>Text</span>
        <MarkdownEditor value={body} onChange={setBody} minRows={10} ariaLabel="Draft text" />
      </div>
      <div>
        {src ? (
          <div className="relative inline-block">
            {/* photo-frame: a drawing or a labelled photo in an instruction, read off the page, so it keeps its own shape */}
            <img src={src} alt="The draft's picture" className="max-h-48 rounded border border-line dark:border-slate-700" />
            <button type="button" title="Remove image" aria-label="Remove image" onClick={() => setImage(null)} className="absolute -right-2 -top-2 grid h-11 w-11 place-items-center rounded-full border border-line bg-surface text-muted hover:text-ember-500 dark:border-slate-600 dark:bg-slate-800">
              <X size={14} />
            </button>
          </div>
        ) : (
          <button type="button" className={button} disabled={upload.isPending} onClick={pick.pick}><ImagePlus size={15} /> {upload.isPending ? "Uploading…" : "Add an image"}</button>
        )}
        {pick.input}
      </div>
      <label className={label}>
        <span className="block text-muted">What changed</span>
        <textarea className="input w-full" rows={2} maxLength={5000} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      <label className="flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-200">
        <input type="checkbox" className="accent-cobble-500" checked={readAgain} onChange={(e) => setReadAgain(e.target.checked)} />
        The people who read it have to read it again
      </label>
      <div className="flex justify-end gap-2">
        <button type="button" className={button} onClick={onDone}>Cancel</button>
        <button type="button" className={primary} disabled={!title.trim() || !rev.trim() || save.isPending} onClick={() => save.mutate()}>{save.isPending ? "Saving…" : "Save draft"}</button>
      </div>
    </div>
  );
}
