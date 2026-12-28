// Instructions and specs on any record: what is released for it, one tap from
// its text, and the door to attach another.
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { errorSentence, QueryError, SearchInput, useCan, useToast, type EntityDetailPanelCtx } from "@cobblr/platform-web";
import { Paperclip, X } from "lucide-react";
import { KnowledgeApi } from "./api.js";
import { PinnedDocuments } from "./PinnedDocuments.js";
import { Badge, button, DocBadge, useAct } from "./shared.js";

export function DocumentsPanel({ ctx, getToken }: { ctx: EntityDetailPanelCtx; getToken: () => string | null }) {
  const api = useMemo(() => new KnowledgeApi(ctx.slug, getToken), [ctx.slug, getToken]);
  const kind = ctx.kind ?? "";
  const act = useAct();
  const toast = useToast();
  const mayAttach = useCan("knowledge:attach-document");
  const mayDetach = useCan("knowledge:detach-document");
  const [adding, setAdding] = useState(false);
  const q = useQuery({ queryKey: ["knowledge-attached", ctx.slug, kind, ctx.entityId], queryFn: () => api.documentsOn(kind, ctx.entityId), enabled: !!kind });
  const change = useMutation({
    mutationFn: ({ action, document }: { action: "attach" | "detach"; document: string }) => act(`knowledge:${action}-document`, { kind, id: ctx.entityId }, { document }),
    onSuccess: (said) => {
      toast.success(said);
      setAdding(false);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (q.isError) return <QueryError what="its instructions" onRetry={() => void q.refetch()} />;
  if (!q.data) return <p className="text-sm text-muted">Loading…</p>;
  const { items } = q.data;
  return (
    <div className="space-y-2" data-testid="documents-panel">
      <PinnedDocuments api={api} slug={ctx.slug} kind={kind} id={ctx.entityId} />
      {items.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700">
          {items.map((d) => (
            <li key={d.id} className="flex items-center gap-1 pl-3">
              <Link to={`/knowledge/${d.id}`} className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-2 py-2 text-sm hover:text-accent">
                <span className="min-w-0 break-words">{d.code ? `${d.code} ` : ""}{d.title}</span>
                {d.controlled && <DocBadge status={d.doc_status} rev={d.rev} />}
                {d.to_read && <Badge tone="wait">Read it first</Badge>}
              </Link>
              {mayDetach && <button type="button" title="Detach" aria-label={`Detach ${d.title}`} className="grid h-11 w-11 shrink-0 place-items-center text-muted hover:text-ember-500" disabled={change.isPending} onClick={() => change.mutate({ action: "detach", document: d.id })}><X size={14} /></button>}
            </li>
          ))}
        </ul>
      )}
      {!items.length && !adding && <p className="text-sm text-muted">No instruction or spec is attached.</p>}
      {mayAttach && !adding && <button type="button" className={button} onClick={() => setAdding(true)}><Paperclip size={15} /> Attach a document</button>}
      {adding && <Choose api={api} slug={ctx.slug} have={new Set([...items.map((d) => d.id), ctx.entityId])} busy={change.isPending} onPick={(id) => change.mutate({ action: "attach", document: id })} onCancel={() => setAdding(false)} />}
    </div>
  );
}

function Choose({ api, slug, have, busy, onPick, onCancel }: { api: KnowledgeApi; slug: string; have: ReadonlySet<string>; busy: boolean; onPick: (id: string) => void; onCancel: () => void }) {
  const [q, setQ] = useState("");
  const [asked, setAsked] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setAsked(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);
  const found = useQuery({ queryKey: ["knowledge", slug, "pick", asked], queryFn: () => api.findEntries(asked) });
  const items = (found.data?.items ?? []).filter((e) => !have.has(e.id) && e.doc_status !== "obsolete");
  return (
    <div className="space-y-2">
      <SearchInput value={q} onChange={setQ} placeholder="Search the knowledge base…" />
      {found.isError && <QueryError what="the knowledge base" onRetry={() => void found.refetch()} />}
      {found.isSuccess && !items.length && <p className="text-sm text-muted">{asked ? "Nothing matches." : "Nothing to attach yet."} <Link className="text-accent underline" to="/knowledge">Open the knowledge base</Link></p>}
      {items.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line dark:divide-slate-700 dark:border-slate-700">
          {items.map((e) => (
            <li key={e.id}>
              <button type="button" disabled={busy} onClick={() => onPick(e.id)} className="flex min-h-11 w-full flex-wrap items-center gap-2 px-3 py-2 text-left text-sm hover:bg-subtle disabled:opacity-50 dark:hover:bg-slate-800">
                <span className="min-w-0 break-words">{e.code ? `${e.code} ` : ""}{e.title}</span>
                {e.controlled && <DocBadge status={e.doc_status} rev={e.rev} />}
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className={button} onClick={onCancel}>Cancel</button>
    </div>
  );
}
