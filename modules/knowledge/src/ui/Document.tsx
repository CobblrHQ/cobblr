// A controlled document: the released text first (that is what a person opens it
// for), then signing for it, the revision in progress, who reads it, what it is
// attached to and every revision there was.
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContributedDetailPanels, CustomFieldsPanel, editOf, errorSentence, FieldPack, fieldNeed, Lightbox, Markdown, PersonSelect, QueryError, RecordFormModal, useCan, useConfirm, useImageSrc, useRoleAtLeast, useSentWords, useToast } from "@cobblr/platform-web";
import { Archive, BadgeCheck, BookCheck, FilePen, Send, Trash2, Undo2 } from "lucide-react";
import { dayLabel } from "@cobblr/platform-contract/day";
import type { DocumentView, Entry, KnowledgeApi, Revision } from "./api.js";
import { DraftEditor } from "./DraftEditor.js";
import { Readers } from "./Readers.js";
import { box, button, DocBadge, heading, moment, primary, refresh, RevisionBadge, useAct } from "./shared.js";

export function DocumentSheet({ api, slug, entry, kinds, gone, onClose }: { api: KnowledgeApi; slug: string; entry: Entry; kinds: readonly string[]; gone?: ReactNode; onClose: () => void }) {
  const q = useQuery({ queryKey: ["knowledge-document", slug, entry.id], queryFn: () => api.document(entry.id), enabled: !gone });
  const doc = q.data;
  const e = doc?.entry ?? entry;
  const category = e.kind;
  return (
    <RecordFormModal open onClose={onClose} title={e.code ? `${e.code} ${e.title}` : e.title}>
      <div className="space-y-4" data-testid="controlled-document">
        {gone}
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <DocBadge status={e.doc_status} rev={e.rev} />
          {e.doc_status === "released" && e.effective_date && <span>In use since {dayLabel(e.effective_date)}</span>}
          {category && <span>{category}</span>}
        </div>
        {q.isError && !doc && <QueryError what="this document" onRetry={() => void q.refetch()} />}
        {!doc && q.isLoading && <p className="text-sm text-muted">Loading…</p>}
        {doc && <InForce doc={doc} />}
        {doc && <InProgress api={api} slug={slug} doc={doc} />}
        {doc && <Readers doc={doc} />}
        {doc && doc.attached_to.length > 0 && (
          <section className={box} aria-label="Attached to">
            <span className={heading}>Attached to</span>
            <ul className="mt-1 text-sm">
              {doc.attached_to.map((a) => <li key={`${a.kind}:${a.id}`} className="flex min-h-11 items-center">{a.url ? <Link className="text-accent hover:underline" to={a.url}>{a.title}</Link> : <span className="text-muted">{a.title}</span>}</li>)}
            </ul>
          </section>
        )}
        {doc && <History doc={doc} />}
        {doc && <Details key={doc.entry.id} api={api} slug={slug} entry={doc.entry} kinds={kinds} />}
        {!gone && <ContributedDetailPanels target="knowledge:entry" ctx={{ slug, entityId: entry.id, entityTitle: e.title }} />}
        {doc && <Retire api={api} slug={slug} doc={doc} onClose={onClose} />}
      </div>
    </RecordFormModal>
  );
}

function Text({ title, body, image }: { title: string; body: string | null; image: string | null }) {
  const src = useImageSrc(image);
  const [big, setBig] = useState(false);
  return (
    <div className="space-y-3 rounded-md border border-line px-3 py-2 dark:border-slate-700">
      {body?.trim() ? <Markdown>{body}</Markdown> : !image && <p className="text-sm text-faint">Empty.</p>}
      {src && (
        <button type="button" onClick={() => setBig(true)} aria-label="Open the image" className="block cursor-zoom-in">
          {/* photo-frame: a drawing or a labelled photo in an instruction, read off the page, so it keeps its own shape */}
          <img src={src} alt={title} className="max-h-96 max-w-full rounded" />
        </button>
      )}
      {big && src && <Lightbox items={[{ key: "text", caption: title, src }]} index={0} onClose={() => setBig(false)} />}
    </div>
  );
}

function InForce({ doc }: { doc: DocumentView }) {
  const act = useAct();
  const toast = useToast();
  const mayRead = useCan("knowledge:record-reading");
  const { entry: e, mine } = doc;
  const read = useMutation({
    mutationFn: () => act("knowledge:record-reading", { kind: "knowledge:entry", id: e.id }, { rev: e.rev }),
    onSuccess: (said) => toast.success(said),
    onError: (err) => toast.error(errorSentence(err)),
  });
  if (e.doc_status === "obsolete") return <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-400">Obsolete. Do not work to it. Its old revisions are listed below.</p>;
  if (e.doc_status !== "released") return <p className="text-sm text-muted">Not released yet. It has no text anyone may work to until a revision is approved.</p>;
  const owes = !!mine?.on_list && mine.state !== "read";
  return (
    <section className="space-y-2" aria-label={`Revision ${e.rev}`}>
      {owes && <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">{mine.state === "again" ? `You read revision ${mine.rev}. It has changed since: read revision ${e.rev} and say so below.` : "You have to read this. Say so at the end."}</p>}
      <Text title={e.title} body={e.body} image={e.image_path} />
      {mine?.state === "read" && <p className="flex items-center gap-1.5 text-sm text-emerald-700 dark:text-emerald-400"><BookCheck size={15} /> You have read this.</p>}
      {mine && mine.state !== "read" && mayRead && <button type="button" className={owes ? primary : button} disabled={read.isPending} onClick={() => read.mutate()}><BookCheck size={15} /> I have read revision {e.rev}</button>}
    </section>
  );
}

function InProgress({ api, slug, doc }: { api: KnowledgeApi; slug: string; doc: DocumentView }) {
  const act = useAct();
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const member = useRoleAtLeast(["member"]);
  const mayStart = useCan("knowledge:start-revision");
  const maySend = useCan("knowledge:submit-revision");
  const mayReturn = useCan("knowledge:return-revision");
  const mayApprove = useCan("knowledge:approve-revision");
  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [approver, setApprover] = useState("");
  const [returning, setReturning] = useState(false);
  const [note, setNote] = useState("");
  const [from, setFrom] = useState<string | null>(null);
  const { open: r, entry } = doc;
  const entity = { kind: "knowledge:entry", id: entry.id };
  const sentNote = useSentWords(note);
  const run = useMutation({
    mutationFn: ({ action, args }: { action: string; args?: Record<string, unknown> }) => {
      sentNote.sending();
      return act(`knowledge:${action}`, entity, args);
    },
    onSuccess: (said, { action }) => {
      toast.success(said);
      setAsking(false);
      setReturning(false);
      if (sentNote.landed()) setNote("");
      setFrom(null);
      if (action === "start-revision") setEditing(true);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const discard = useMutation({
    mutationFn: () => api.discardRevision(r!.id),
    onSuccess: () => refresh(qc, slug),
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (!r) return mayStart ? <button type="button" className={button} disabled={run.isPending} onClick={() => run.mutate({ action: "start-revision" })}><FilePen size={15} /> Start a revision</button> : null;
  const effective = from ?? r.effective_date ?? doc.today;
  return (
    <section className={`${box} space-y-3`} aria-label={`Revision ${r.rev} in progress`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-content dark:text-mortar-100">Revision {r.rev}</span>
        <RevisionBadge r={r} />
      </div>
      {r.status === "draft" && r.returned_note && <p className="text-sm text-amber-700 dark:text-amber-400">Sent back: {r.returned_note}</p>}
      {r.status === "in_review" && <p className="text-sm text-muted">Sent {moment(r.submitted_at)}{r.submitted_by_name ? ` by ${r.submitted_by_name}` : ""}{r.asked_name ? `, for ${r.asked_name} to approve` : ""}.</p>}
      {r.status === "approved" && <p className="text-sm text-muted">Approved{r.approved_by_name ? ` by ${r.approved_by_name}` : ""}. It replaces {entry.rev ? `revision ${entry.rev}` : "nothing"} on {dayLabel(r.effective_date)}.</p>}
      {editing && r.status === "draft" ? (
        <DraftEditor key={r.id} api={api} slug={slug} draft={r} today={doc.today} onDone={() => setEditing(false)} />
      ) : (
        <>
          {r.change_notes && <p className="whitespace-pre-line text-sm text-content dark:text-mortar-200">What changed: {r.change_notes}</p>}
          <Text title={r.title} body={r.body} image={r.image_path} />
          {asking && (
            <div className="space-y-2">
              <PersonSelect value={approver} onChange={(v) => setApprover(v ?? "")} label="Who should approve it" className="input min-h-11 w-full" />
              <p className="text-xs text-muted">Leave it empty to ask everyone who approves documents.</p>
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" className={button} onClick={() => setAsking(false)}>Cancel</button>
                <button type="button" className={primary} disabled={run.isPending} onClick={() => run.mutate({ action: "submit-revision", args: approver ? { approver } : {} })}><Send size={15} /> Send</button>
              </div>
            </div>
          )}
          {returning && (
            <div className="space-y-2">
              <textarea className="input w-full" rows={2} maxLength={2000} aria-label="What needs changing" placeholder="What needs changing" value={note} onChange={(e) => setNote(e.target.value)} />
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" className={button} onClick={() => setReturning(false)}>Cancel</button>
                <button type="button" className={primary} disabled={run.isPending} onClick={() => run.mutate({ action: "return-revision", args: note.trim() ? { note } : {} })}><Undo2 size={15} /> Take back</button>
              </div>
            </div>
          )}
          {!asking && !returning && (
            <div className="flex flex-wrap items-end gap-2">
              {r.status === "draft" && member && <button type="button" className={button} onClick={() => setEditing(true)}><FilePen size={15} /> Edit</button>}
              {r.status === "draft" && maySend && <button type="button" className={primary} onClick={() => setAsking(true)}><Send size={15} /> Send for approval</button>}
              {r.status === "draft" && member && doc.revisions.length > 1 && (
                <button type="button" className={button} disabled={discard.isPending} onClick={async () => { if (await confirm({ title: "Throw this draft away?", message: `Revision ${r.rev} and its text go. What is in use stays.`, confirmLabel: "Throw away", destructive: true })) discard.mutate(); }}><Trash2 size={15} /> Throw away</button>
              )}
              {r.status === "in_review" && mayApprove && (
                <>
                  <label className="block space-y-1 text-sm"><span className="block text-muted">In use from</span><input type="date" className="input min-h-11" min={doc.today} value={effective} onChange={(e) => setFrom(e.target.value)} /></label>
                  <button type="button" className={primary} disabled={run.isPending} onClick={() => run.mutate({ action: "approve-revision", args: { effective_date: effective } })}><BadgeCheck size={15} /> Approve and release</button>
                </>
              )}
              {r.status !== "draft" && mayReturn && <button type="button" className={button} onClick={() => setReturning(true)}><Undo2 size={15} /> Take back to a draft</button>}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function History({ doc }: { doc: DocumentView }) {
  return (
    <section className={box} aria-label="Revisions">
      <span className={heading}>Revisions</span>
      <ul className="mt-1 divide-y divide-line dark:divide-slate-700">
        {doc.revisions.map((r) => (
          <li key={r.id}>
            <Link to={`/knowledge/revisions/${r.id}`} className="flex min-h-11 items-center justify-between gap-2 py-1 text-sm hover:text-accent">
              <span className="min-w-0 break-words">
                <span className="font-medium">Revision {r.rev}</span>
                <span className="block text-xs text-muted">{[r.released_at && `Released ${moment(r.released_at)}`, r.approved_by_name && `approved by ${r.approved_by_name}`, r.change_notes].filter(Boolean).join(", ")}</span>
              </span>
              <RevisionBadge r={r} />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The document's own category, number and pin: not part of what is approved. */
function Details({ api, slug, entry: shown, kinds }: { api: KnowledgeApi; slug: string; entry: Entry; kinds: readonly string[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const member = useRoleAtLeast(["member"]);
  const [entry, setOpened] = useState(shown);
  const [kind, setKind] = useState(entry.kind ?? "");
  const [code, setCode] = useState(entry.code ?? "");
  const [fields, setFields] = useState<Record<string, unknown>>(entry.metadata ?? {});
  const edit = editOf(entry, { kind: kind || null, code: code.trim() || null });
  const save = useMutation({
    mutationFn: () => api.updateEntry(entry.id, edit as never),
    onSuccess: (e) => {
      setOpened(e);
      toast.success("Saved");
      void refresh(qc, slug);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const setField = useMutation({
    mutationFn: (m: Record<string, unknown>) => api.updateEntry(entry.id, editOf(entry, { metadata: m }) as never),
    onSuccess: (e) => setFields(e.metadata ?? {}),
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (!member) return null;
  const choices = entry.kind && !kinds.includes(entry.kind) ? [entry.kind, ...kinds] : kinds;
  return (
    <section className="space-y-2" aria-label="Details">
      <FieldPack
        maxCols={2}
        items={[
          { need: fieldNeed("kind", { control: "choice", label: "Category", choices }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">Category</span><select className="input w-full" value={kind} onChange={(e) => setKind(e.target.value)}><option value="">None</option>{choices.map((k) => <option key={k} value={k}>{k}</option>)}</select></label> },
          { need: fieldNeed("code", { control: "text", label: "Document number" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">Document number</span><input className="input w-full" value={code} maxLength={200} onChange={(e) => setCode(e.target.value)} /></label> },
        ]}
      />
      {Object.keys(edit.body).length > 0 && <button type="button" className={button} disabled={save.isPending} onClick={() => save.mutate()}>{save.isPending ? "Saving…" : "Save details"}</button>}
      <CustomFieldsPanel entityKind="knowledge:entry" entityId={entry.id} values={fields} onCommit={(name, value) => setField.mutate({ [name]: value })} />
    </section>
  );
}

function Retire({ api, slug, doc, onClose }: { api: KnowledgeApi; slug: string; doc: DocumentView; onClose: () => void }) {
  const act = useAct();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const member = useRoleAtLeast(["member"]);
  const mayRetire = useCan("knowledge:make-obsolete");
  const { entry: e } = doc;
  const retire = useMutation({
    mutationFn: () => act("knowledge:make-obsolete", { kind: "knowledge:entry", id: e.id }),
    onSuccess: (said) => toast.success(said),
    onError: (err) => toast.error(errorSentence(err)),
  });
  const del = useMutation({
    mutationFn: () => api.deleteEntry(e.id),
    onSuccess: () => {
      void refresh(qc, slug);
      onClose();
    },
    onError: (err) => toast.error(errorSentence(err)),
  });
  if (e.doc_status === "released" && mayRetire)
    return <button type="button" className={button} disabled={retire.isPending} onClick={async () => { if (await confirm({ title: "Make it obsolete?", message: `${e.title} stops showing where work is done. Its revisions and who read them are kept.`, confirmLabel: "Make obsolete", destructive: true })) retire.mutate(); }}><Archive size={15} /> Make obsolete</button>;
  const everReleased = doc.revisions.some((r) => r.status === "released" || r.status === "obsolete");
  if (!everReleased && member)
    return <button type="button" className={button} disabled={del.isPending} onClick={async () => { if (await confirm({ title: "Delete this document?", message: e.title, confirmLabel: "Delete", destructive: true })) del.mutate(); }}><Trash2 size={15} /> Delete</button>;
  return null;
}

/** One revision by its own address, whatever became of it. */
export function RevisionSheet({ api, slug, id, onClose }: { api: KnowledgeApi; slug: string; id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ["knowledge-revision", slug, id], queryFn: () => api.revision(id) });
  const r: Revision | undefined = q.data;
  const qc = useQueryClient();
  const toast = useToast();
  const setField = useMutation({
    mutationFn: (metadata: Record<string, unknown>) => api.updateRevision(id, editOf({ metadata: r?.metadata ?? {} }, { metadata })),
    onSuccess: () => refresh(qc, slug),
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <RecordFormModal open onClose={onClose} title={r ? `${r.title}, revision ${r.rev}` : "Revision"}>
      <div className="space-y-3">
        {q.isError && <QueryError what="this revision" onRetry={() => void q.refetch()} />}
        {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
        {r && (
          <>
            {r.status !== "released" && <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">{r.status === "obsolete" ? "An old revision. Do not work to it." : "Not released. Do not work to it yet."}</p>}
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <RevisionBadge r={r} />
              {r.released_at && <span>Released {moment(r.released_at)}{r.approved_by_name ? `, approved by ${r.approved_by_name}` : ""}</span>}
            </div>
            {r.change_notes && <p className="whitespace-pre-line text-sm text-content dark:text-mortar-200">What changed: {r.change_notes}</p>}
            <Text title={r.title} body={r.body} image={r.image_path} />
            <Link className={button} to={`/knowledge/${r.entry_id}`}>Open the document</Link>
            <CustomFieldsPanel entityKind="knowledge:revision" entityId={r.id} values={r.metadata ?? {}} onCommit={(name, value) => setField.mutate({ [name]: value })} />
            <ContributedDetailPanels target="knowledge:revision" ctx={{ slug, entityId: r.id, entityTitle: `${r.title}, revision ${r.rev}` }} />
          </>
        )}
      </div>
    </RecordFormModal>
  );
}
