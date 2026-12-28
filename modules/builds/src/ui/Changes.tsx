// Change orders: the list, and one change from asked for to released.
import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CollectionHeader, ContributedDetailPanels, CustomFieldsPanel, editOf, errorSentence, FieldPack, fieldNeed, headerButton, PersonSelect, QueryError, RecordFormModal, SearchInput, SegmentedChoice, useCan, useConfirm, useListSearch, usePageTitle, useRecordInPath, useRoleAtLeast, useSentWords, useToast } from "@cobblr/platform-web";
import { ArrowRight, BadgeCheck, Ban, Hammer, Play, Plus, Send, Undo2, X } from "lucide-react";
import { countOf } from "@cobblr/platform-contract/plural";
import { dayLabel } from "@cobblr/platform-contract/day";
import type { BuildsApi, ChangePart, ChangeView, PartOption } from "./api.js";
import { AskForChange } from "./PartRevisions.js";
import { PartPick } from "./PartPick.js";
import { box, button, ChangeBadge, heading, listBox, moment, primary, refreshBuilds, RevisionBadge, useAct } from "./revisions-shared.js";

export function Changes({ api, slug }: { api: BuildsApi; slug: string }) {
  usePageTitle("Changes");
  const [open, setOpen] = useRecordInPath("builds", { sub: "changes" });
  const [search, setSearch] = useListSearch("q");
  const [offset, setOffset] = useState(0);
  const [which, setWhich] = useState<"open" | "all">("open");
  const [asking, setAsking] = useState(false);
  const mayAsk = useCan("builds:request-change");
  const q = useQuery({ queryKey: ["builds-changes", slug, which, search, offset], queryFn: () => api.changes({ ...(which === "open" ? { status: "open" as const } : {}), q: search, offset }) });
  const items = q.data?.items ?? [];
  return (
    <div className="max-w-4xl space-y-4">
      <CollectionHeader
        title="Changes"
        kind="builds:change"
        exportQuery={search}
        nav={<Link to="/builds">Builds</Link>}
        search={<SearchInput aria-label="Search changes" value={search} onChange={(v) => { setSearch(v); setOffset(0); }} />}
        actions={mayAsk && <button type="button" className={headerButton("primary")} onClick={() => setAsking(true)}><Plus size={14} /> Ask for a change</button>}
      />
      <SegmentedChoice label="Which changes" value={which} onChange={(v) => { setWhich(v === "all" ? "all" : "open"); setOffset(0); }} options={[{ value: "open", label: "Open" }, { value: "all", label: "All" }]} />
      {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {q.isError && <QueryError what="changes" onRetry={() => void q.refetch()} />}
      {q.isSuccess && !items.length && <p className="text-sm text-muted">{search ? "No change matches your search." : which === "open" ? "Nothing is being changed." : "No changes yet. Ask for one from a part's page, or here."}</p>}
      {items.length > 0 && (
        <ul className={listBox} aria-label="Changes">
          {items.map((c) => (
            <li key={c.id}>
              <Link to={`/builds/changes/${c.id}`} className="flex min-h-12 items-center justify-between gap-3 px-3 py-2 text-sm hover:text-accent">
                <span className="min-w-0 break-words"><span className="font-medium">{c.name}</span><span className="block text-xs text-muted">{c.parts.join(", ")}</span></span>
                <ChangeBadge status={c.status} from={c.effective_date} />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {(offset > 0 || q.data?.complete === false) && (
        <nav aria-label="Change pages" className="flex items-center gap-3">
          <button type="button" className={button} disabled={offset === 0 || q.isFetching} onClick={() => setOffset(offset - 50)}>Previous</button>
          <button type="button" className={button} disabled={q.data?.complete !== false || q.isFetching} onClick={() => setOffset(offset + 50)}>Next</button>
        </nav>
      )}
      {asking && <NewChange api={api} onClose={() => setAsking(false)} onMade={(id) => { setAsking(false); setOpen(id); }} />}
      {open && <ChangeSheet key={open} api={api} slug={slug} id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function NewChange({ api, onClose, onMade }: { api: BuildsApi; onClose: () => void; onMade: (id: string) => void }) {
  const act = useAct();
  const toast = useToast();
  const [part, setPart] = useState<PartOption | null>(null);
  const ask = useMutation({
    mutationFn: (args: { title: string; reason?: string }) => act("builds:request-change", { kind: "inventory:part", id: part!.id }, args),
    onSuccess: ({ said, data }) => {
      toast.success(said);
      onMade(String(data.change));
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <RecordFormModal open onClose={onClose} title="Ask for a change">
      {part ? (
        <div className="space-y-3">
          <p className="text-sm text-content dark:text-mortar-200">A change to {part.title}</p>
          <AskForChange busy={ask.isPending} onAsk={(args) => ask.mutate(args)} onCancel={onClose} />
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-sm text-muted">Which part should change? More can be added later.</p>
          <PartPick api={api} onPick={setPart} onCancel={onClose} />
        </div>
      )}
    </RecordFormModal>
  );
}

export function ChangeSheet({ api, slug, id, onClose }: { api: BuildsApi; slug: string; id: string; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ["builds-change", slug, id], queryFn: () => api.change(id) });
  const c = q.data;
  const setField = useMutation({
    mutationFn: (metadata: Record<string, unknown>) => api.updateChange(id, editOf(c, { metadata })),
    onSuccess: () => refreshBuilds(qc),
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <RecordFormModal open onClose={onClose} title={c?.name ?? "Change"}>
      <div className="space-y-4" data-testid="change-order">
        {q.isError && !c && <QueryError what="this change" onRetry={() => void q.refetch()} />}
        {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
        {c && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <ChangeBadge status={c.status} from={c.effective_date} />
              <span>{whoDid(c)}</span>
            </div>
            {c.decision_note && <p className="text-sm text-amber-700 dark:text-amber-400">{c.decision_note}</p>}
            <Plan key={`${c.id}:${c.status}`} api={api} change={c} />
            <Parts api={api} change={c} />
            <Decide change={c} />
            <CustomFieldsPanel entityKind="builds:change" entityId={c.id} values={c.metadata ?? {}} onCommit={(name, value) => setField.mutate({ [name]: value })} />
            <ContributedDetailPanels target="builds:change" ctx={{ slug, entityId: c.id, entityTitle: c.name }} />
          </>
        )}
      </div>
    </RecordFormModal>
  );
}

function whoDid(c: ChangeView): string {
  const by = (name: string | null) => (name ? ` by ${name}` : "");
  if (c.status === "released") return `Released ${moment(c.released_at)}, approved${by(c.approved_by_name)}`;
  if (c.status === "approved") return `Approved${by(c.approved_by_name)}. It takes effect on ${dayLabel(c.effective_date)}.`;
  if (c.status === "in_review") return `Sent ${moment(c.submitted_at)}${by(c.submitted_by_name)}${c.asked_name ? `, for ${c.asked_name} to approve` : ""}`;
  if (c.status === "in_work") return `Taken on${by(c.accepted_by_name)}`;
  return `Asked for ${moment(c.created_at)}${by(c.requested_by_name)}`;
}

const OPEN_JOBS = [{ value: "finish", label: "Finish on the old revision" }, { value: "move", label: "Move the ones not started" }] as const;

/** Why, from when, and what happens to work and stock already under way. */
function Plan({ api, change: shown }: { api: BuildsApi; change: ChangeView }) {
  const qc = useQueryClient();
  const toast = useToast();
  const member = useRoleAtLeast(["member"]);
  const [c, setOpened] = useState(shown);
  const [title, setTitle] = useState(c.title);
  const [reason, setReason] = useState(c.reason ?? "");
  const [from, setFrom] = useState(c.effective_date ?? "");
  const [openJobs, setOpenJobs] = useState(c.open_jobs);
  const [stock, setStock] = useState(c.stock_note ?? "");
  const edit = editOf(c, { title: title.trim(), reason: reason.trim() || null, effective_date: from || null, open_jobs: openJobs, stock_note: stock.trim() || null });
  const save = useMutation({
    mutationFn: () => api.updateChange(c.id, edit),
    onSuccess: async (row) => {
      setOpened({ ...c, ...row });
      await refreshBuilds(qc);
      toast.success("Saved");
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (!member || (c.status !== "requested" && c.status !== "in_work"))
    return (
      <div className="space-y-1 text-sm text-content dark:text-mortar-200">
        {c.reason && <p className="whitespace-pre-line">{c.reason}</p>}
        <p className="text-muted">Jobs already planned: {OPEN_JOBS.find((o) => o.value === c.open_jobs)!.label.toLowerCase()}.</p>
        {c.stock_note && <p className="whitespace-pre-line text-muted">Stock already made: {c.stock_note}</p>}
      </div>
    );
  const label = "block space-y-1 text-sm";
  return (
    <section className="space-y-3" aria-label="The change">
      <FieldPack
        maxCols={2}
        items={[
          { need: fieldNeed("title", { control: "text", label: "What changes", valueLength: c.title.length }), node: <label className={label}><span className="block text-muted">What changes</span><input className="input min-h-11 w-full" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></label> },
          { need: fieldNeed("effective_date", { control: "date", label: "In use from" }), node: <label className={label}><span className="block text-muted">In use from (once approved)</span><input type="date" className="input min-h-11 w-full" min={c.today} value={from} onChange={(e) => setFrom(e.target.value)} /></label> },
          { need: fieldNeed("open_jobs", { control: "choice", label: "Jobs already planned", choices: OPEN_JOBS.map((o) => o.label) }), node: <label className={label}><span className="block text-muted">Jobs already planned</span><select className="input min-h-11 w-full" value={openJobs} onChange={(e) => setOpenJobs(e.target.value === "move" ? "move" : "finish")}>{OPEN_JOBS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label> },
        ]}
      />
      <label className={label}><span className="block text-muted">Why</span><textarea className="input w-full" rows={2} maxLength={5000} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <label className={label}><span className="block text-muted">Stock already made to the old revision</span><textarea className="input w-full" rows={2} maxLength={2000} placeholder="Use it up, rework it or scrap it" value={stock} onChange={(e) => setStock(e.target.value)} /></label>
      {Object.keys(edit.body).length > 0 && <button type="button" className={button} disabled={save.isPending || !title.trim()} onClick={() => save.mutate()}>{save.isPending ? "Saving…" : "Save"}</button>}
    </section>
  );
}

function Parts({ api, change: c }: { api: BuildsApi; change: ChangeView }) {
  const act = useAct();
  const toast = useToast();
  const confirm = useConfirm();
  const mayAdd = useCan("builds:add-to-change");
  const mayRemove = useCan("builds:remove-from-change");
  const [adding, setAdding] = useState(false);
  const early = c.status === "requested" || c.status === "in_work";
  const run = useMutation({
    mutationFn: ({ action, part }: { action: "add-to-change" | "remove-from-change"; part: string }) => act(`builds:${action}`, { kind: "builds:change", id: c.id }, { part }),
    onSuccess: ({ said }) => {
      toast.success(said);
      setAdding(false);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const remove = async (p: ChangePart) => {
    if (!p.to || (await confirm({ title: `Take ${p.part_name} out?`, message: `Its draft revision ${p.to.rev} and the build edited for it go. What is in use stays.`, confirmLabel: "Take out", destructive: true }))) run.mutate({ action: "remove-from-change", part: p.part_id });
  };
  return (
    <section className="space-y-2" aria-label="Parts">
      <span className={heading}>Parts</span>
      <ul className={listBox}>
        {c.parts.map((p) => (
          <li key={p.part_id} className="space-y-1 px-3 py-2 text-sm" data-testid="change-part">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 break-words">
                {p.part_url ? <Link className="font-medium hover:text-accent" to={p.part_url}>{p.part_name}</Link> : <span className="font-medium">{p.part_name}</span>}
                <span className="ml-2 inline-flex flex-wrap items-center gap-1 text-muted">
                  {p.from ? <Link className="text-accent hover:underline" to={`/builds/revisions/${p.from.id}`}>Rev {p.from.rev}</Link> : p.to ? "New" : "No revisions yet"}
                  {p.to && <><ArrowRight size={13} /> <Link className="text-accent hover:underline" to={`/builds/revisions/${p.to.id}`}>Rev {p.to.rev}</Link> <RevisionBadge status={p.to.status} from={p.to.effective_date} /></>}
                </span>
              </span>
              {early && mayRemove && c.parts.length > 1 && <button type="button" title="Take out" aria-label={`Take ${p.part_name} out`} disabled={run.isPending} className="grid h-11 w-11 shrink-0 place-items-center text-muted hover:text-ember-500" onClick={() => void remove(p)}><X size={15} /></button>}
            </div>
            {p.to?.recipes.map((b) => <Link key={b.id} to={`/builds/${b.id}`} className="flex min-h-11 items-center gap-1.5 text-accent hover:underline"><Hammer size={14} className="shrink-0" /> {p.to!.status === "draft" ? `Edit how rev ${p.to!.rev} is made` : `How rev ${p.to!.rev} is made`}{p.to!.recipes.length > 1 ? `: ${b.name}` : ""}</Link>)}
            {c.status !== "released" && (p.open_jobs > 0 || !!p.on_hand) && <p className="text-xs text-muted">{[p.open_jobs > 0 && `${countOf(p.open_jobs, "job")} planned to the old revision, ${p.movable_jobs} not started`, !!p.on_hand && `${p.on_hand} in stock`].filter(Boolean).join(". ")}</p>}
          </li>
        ))}
      </ul>
      {early && mayAdd && !adding && <button type="button" className={button} onClick={() => setAdding(true)}><Plus size={15} /> Add a part</button>}
      {adding && <PartPick api={api} have={new Set(c.parts.map((p) => p.part_id))} busy={run.isPending} onPick={(p) => run.mutate({ action: "add-to-change", part: p.id })} onCancel={() => setAdding(false)} />}
    </section>
  );
}

/** What can happen to it next, for whoever may do it. */
function Decide({ change: c }: { change: ChangeView }) {
  const act = useAct();
  const toast = useToast();
  const mayAccept = useCan("builds:accept-change");
  const maySend = useCan("builds:submit-change");
  const mayReturn = useCan("builds:return-change");
  const mayApprove = useCan("builds:approve-change");
  const mayDecline = useCan("builds:decline-change");
  const [asking, setAsking] = useState<"approver" | "return-change" | "decline-change" | null>(null);
  const [approver, setApprover] = useState("");
  const [note, setNote] = useState("");
  const [from, setFrom] = useState<string | null>(null);
  const sentNote = useSentWords(note);
  const run = useMutation({
    mutationFn: ({ action, args }: { action: string; args?: Record<string, unknown> }) => {
      sentNote.sending();
      return act(`builds:${action}`, { kind: "builds:change", id: c.id }, args);
    },
    onSuccess: ({ said }) => {
      toast.success(said);
      setAsking(null);
      if (sentNote.landed()) setNote("");
      setFrom(null);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (c.status === "released") return null;
  const early = c.effective_date && c.effective_date > c.today ? c.effective_date : c.today;
  const effective = from ?? early;
  if (asking === "approver")
    return (
      <div className={`${box} space-y-2`}>
        <PersonSelect value={approver} onChange={(v) => setApprover(v ?? "")} label="Who should approve it" className="input min-h-11 w-full" />
        <p className="text-xs text-muted">Leave it empty to ask everyone who approves changes. The new revisions are locked until it is decided.</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={button} onClick={() => setAsking(null)}>Cancel</button>
          <button type="button" className={primary} disabled={run.isPending} onClick={() => run.mutate({ action: "submit-change", args: approver ? { approver } : {} })}><Send size={15} /> Send</button>
        </div>
      </div>
    );
  if (asking) {
    const declining = asking === "decline-change";
    return (
      <div className={`${box} space-y-2`}>
        {declining && c.parts.some((p) => p.to) && <p className="text-sm text-muted">The draft revisions made for it are thrown away.</p>}
        <textarea className="input w-full" rows={2} maxLength={2000} aria-label={declining ? "Why not" : "What needs changing"} placeholder={declining ? "Why not" : "What needs changing"} value={note} onChange={(e) => setNote(e.target.value)} />
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={button} onClick={() => setAsking(null)}>Cancel</button>
          <button type="button" className={primary} disabled={run.isPending} onClick={() => run.mutate({ action: asking, args: note.trim() ? { note: note.trim() } : {} })}>{declining ? <><Ban size={15} /> Decline</> : <><Undo2 size={15} /> Take back</>}</button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-end gap-2">
      {(c.status === "requested" || c.status === "declined") && mayAccept && <button type="button" className={primary} disabled={run.isPending} onClick={() => run.mutate({ action: "accept-change" })}><Play size={15} /> Take it on</button>}
      {c.status === "in_work" && maySend && <button type="button" className={primary} onClick={() => setAsking("approver")}><Send size={15} /> Send for approval</button>}
      {c.status === "in_review" && mayApprove && (
        <>
          <label className="block space-y-1 text-sm"><span className="block text-muted">In use from</span><input type="date" className="input min-h-11" min={c.today} value={effective} onChange={(e) => setFrom(e.target.value)} /></label>
          <button type="button" className={primary} disabled={run.isPending} onClick={() => run.mutate({ action: "approve-change", args: { effective_date: effective } })}><BadgeCheck size={15} /> Approve and release</button>
        </>
      )}
      {(c.status === "in_review" || c.status === "approved") && mayReturn && <button type="button" className={button} onClick={() => setAsking("return-change")}><Undo2 size={15} /> Take back to work on</button>}
      {c.status !== "declined" && mayDecline && <button type="button" className={button} onClick={() => setAsking("decline-change")}><Ban size={15} /> Decline</button>}
    </div>
  );
}
