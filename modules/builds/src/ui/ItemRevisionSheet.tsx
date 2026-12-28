// One revision of a part: its recipe, its design files, and which change made it.
import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRecordAsOpened, ContributedDetailPanels, CustomFieldsPanel, editOf, errorSentence, FieldPack, fieldNeed, QueryError, RecordFormModal, useRoleAtLeast, useToast } from "@cobblr/platform-web";
import { ExternalLink, FilePen, Hammer, Plus, X } from "lucide-react";
import { safeHref } from "@cobblr/platform-contract/safe-href";
import { readTypedLink } from "@cobblr/platform-contract/typed-link";
import { dayLabel } from "@cobblr/platform-contract/day";
import type { BuildsApi, ItemRevision } from "./api.js";
import { button, heading, listBox, moment, primary, refreshBuilds, RevisionBadge } from "./revisions-shared.js";

export function ItemRevisionSheet({ api, slug, id, onClose }: { api: BuildsApi; slug: string; id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const member = useRoleAtLeast(["member"]);
  const [editing, setEditing] = useState(false);
  const q = useQuery({ queryKey: ["builds-item-revision", slug, id], queryFn: () => api.itemRevision(id) });
  const r = q.data;
  const setField = useMutation({
    mutationFn: (metadata: Record<string, unknown>) => api.updateItemRevision(id, editOf(r, { metadata })),
    onSuccess: () => refreshBuilds(qc),
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <RecordFormModal open onClose={onClose} title={r ? `${r.part_name} rev ${r.rev}` : "Revision"}>
      <div className="space-y-4">
        {q.isError && <QueryError what="this revision" onRetry={() => void q.refetch()} />}
        {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
        {r && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <RevisionBadge status={r.status} from={r.effective_date} />
              {r.status === "released" && r.effective_date && <span>In use since {dayLabel(r.effective_date)}</span>}
              {r.status === "obsolete" && r.released_at && <span>Released {moment(r.released_at)}</span>}
              {r.part_url && <Link className="text-accent hover:underline" to={r.part_url}>{r.part_name}</Link>}
              {r.change && <Link className="text-accent hover:underline" to={`/builds/changes/${r.change.id}`}>{r.change.name}</Link>}
            </div>
            {editing ? <EditRevision api={api} revision={r} onDone={() => setEditing(false)} /> : <Shown r={r} />}
            <section aria-label="How it is made">
              <span className={heading}>How it is made</span>
              {r.recipes.length === 0 && <p className="mt-1 text-sm text-muted">No build makes this revision yet.{r.status === "draft" ? " Add one on the Builds page: it joins this revision." : ""}</p>}
              {r.recipes.length > 0 && (
                <ul className={`mt-1 ${listBox}`}>
                  {r.recipes.map((b) => <li key={b.id}><Link to={`/builds/${b.id}`} className="flex min-h-11 items-center gap-2 px-3 py-2 text-sm hover:text-accent"><Hammer size={14} className="shrink-0" /> {b.name}</Link></li>)}
                </ul>
              )}
            </section>
            {r.status === "draft" && member && !editing && <button type="button" className={button} onClick={() => setEditing(true)}><FilePen size={15} /> Edit label, notes and links</button>}
            <CustomFieldsPanel entityKind="builds:item-revision" entityId={r.id} values={r.metadata ?? {}} onCommit={(name, value) => setField.mutate({ [name]: value })} />
            <ContributedDetailPanels target="builds:item-revision" ctx={{ slug, entityId: r.id, entityTitle: `${r.part_name} rev ${r.rev}` }} />
          </>
        )}
      </div>
    </RecordFormModal>
  );
}

function Shown({ r }: { r: ItemRevision }) {
  return (
    <div className="space-y-2">
      {r.notes && <p className="whitespace-pre-line text-sm text-content dark:text-mortar-200">{r.notes}</p>}
      {r.links.length > 0 && (
        <ul className={listBox} aria-label="Design files">
          {r.links.map((l) => (
            <li key={`${l.label} ${l.url}`}>
              <a href={safeHref(l.url)} target="_blank" rel="noreferrer" className="flex min-h-11 items-center gap-2 px-3 py-2 text-sm hover:text-accent"><ExternalLink size={14} className="shrink-0" /> <span className="min-w-0 break-words">{l.label}</span></a>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function EditRevision({ api, revision: shown, onDone }: { api: BuildsApi; revision: ItemRevision; onDone: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  // As this form opened it, held still while the sheet behind it refreshes.
  const revision = useRecordAsOpened(shown);
  const [rev, setRev] = useState(revision.rev);
  const [notes, setNotes] = useState(revision.notes ?? "");
  const [links, setLinks] = useState(revision.links);
  const setLink = (i: number, v: Partial<ItemRevision["links"][number]>) => setLinks((all) => all.map((l, j) => (j === i ? { ...l, ...v } : l)));
  const save = useMutation({
    mutationFn: async () => {
      const kept = links.flatMap((l) => {
        const link = readTypedLink(l.url);
        if (!link.ok) throw new Error(`${l.label.trim() || l.url.trim()}: ${link.reason}`);
        return link.url ? [{ label: l.label.trim() || l.url.trim(), url: link.url }] : [];
      });
      const edit = editOf(revision, { rev: rev.trim(), notes: notes.trim() || null, links: kept });
      if (Object.keys(edit.body).length) await api.updateItemRevision(revision.id, edit);
    },
    onSuccess: async () => {
      await refreshBuilds(qc);
      toast.success("Saved");
      onDone();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (rev.trim()) save.mutate(); }}>
      <FieldPack
        maxCols={1}
        items={[
          { need: fieldNeed("rev", { control: "text", label: "Revision" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">Revision</span><input className="input min-h-11 w-32" value={rev} maxLength={20} onChange={(e) => setRev(e.target.value)} /></label> },
          { need: fieldNeed("notes", { control: "text", label: "What changed" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">What changed</span><textarea className="input w-full" rows={3} maxLength={5000} value={notes} onChange={(e) => setNotes(e.target.value)} /></label> },
        ]}
      />
      <div className="space-y-2">
        <span className="block text-sm text-muted">Links to the drawing or CAD model</span>
        {links.map((l, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <input className="input min-h-11 w-40 flex-1" aria-label={`Name of link ${i + 1}`} placeholder="Drawing" value={l.label} maxLength={200} onChange={(e) => setLink(i, { label: e.target.value })} />
            {/* link-typed-ok: read through readTypedLink where it saves */}
            <input inputMode="url" className="input min-h-11 w-60 flex-[2]" aria-label={`Address of link ${i + 1}`} placeholder="https://" value={l.url} maxLength={2000} onChange={(e) => setLink(i, { url: e.target.value })} />
            <button type="button" title="Remove link" aria-label={`Remove link ${i + 1}`} className="grid h-11 w-11 place-items-center text-muted hover:text-ember-500" onClick={() => setLinks((all) => all.filter((_, j) => j !== i))}><X size={15} /></button>
          </div>
        ))}
        <button type="button" className={button} onClick={() => setLinks((all) => [...all, { label: "", url: "" }])}><Plus size={15} /> Add a link</button>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={button} onClick={onDone}>Cancel</button>
        <button type="submit" className={primary} disabled={save.isPending || !rev.trim()}>{save.isPending ? "Saving…" : "Save"}</button>
      </div>
    </form>
  );
}
