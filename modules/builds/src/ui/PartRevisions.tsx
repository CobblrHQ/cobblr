// Revisions on a part's page: which one is in use, what is changing, and the
// door to put the part under control or ask for a change.
import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { errorSentence, FieldPack, fieldNeed, QueryError, useCan, useToast, type EntityDetailPanelCtx } from "@cobblr/platform-web";
import { GitBranch, MessageSquarePlus } from "lucide-react";
import { dayLabel } from "@cobblr/platform-contract/day";
import type { BuildsApi } from "./api.js";
import { button, ChangeBadge, listBox, moment, primary, RevisionBadge, useAct } from "./revisions-shared.js";

export function PartRevisionsPanel({ ctx, api }: { ctx: EntityDetailPanelCtx; api: BuildsApi }) {
  const act = useAct();
  const toast = useToast();
  const mayStart = useCan("builds:start-revisions");
  const mayAsk = useCan("builds:request-change");
  const [doing, setDoing] = useState<"start" | "ask" | null>(null);
  const q = useQuery({ queryKey: ["builds-part-revisions", ctx.slug, ctx.entityId], queryFn: () => api.partRevisions(ctx.entityId) });
  const run = useMutation({
    mutationFn: ({ action, args }: { action: "start-revisions" | "request-change"; args: Record<string, unknown> }) => act(`builds:${action}`, { kind: "inventory:part", id: ctx.entityId }, args),
    onSuccess: ({ said }) => {
      toast.success(said);
      setDoing(null);
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (q.isError) return <QueryError what="its revisions" onRetry={() => void q.refetch()} />;
  if (!q.data) return <p className="text-sm text-muted">Loading…</p>;
  const { revisions, changes } = q.data;
  const controlled = revisions.length > 0;
  return (
    <div className="space-y-3" data-testid="part-revisions">
      {!controlled && <p className="text-sm text-muted">Not under revision control. How it is made can be changed by anyone who edits its build.</p>}
      {controlled && (
        <ul className={listBox}>
          {revisions.map((r) => (
            <li key={r.id}>
              <Link to={`/builds/revisions/${r.id}`} className="flex min-h-11 items-center justify-between gap-2 px-3 py-2 text-sm hover:text-accent">
                <span className="min-w-0 break-words">
                  <span className="font-medium">Revision {r.rev}</span>
                  <span className="block text-xs text-muted">{[r.status === "released" && r.effective_date && `In use since ${dayLabel(r.effective_date)}`, r.status === "obsolete" && r.released_at && `Released ${moment(r.released_at)}`, r.notes].filter(Boolean).join(", ")}</span>
                </span>
                <RevisionBadge status={r.status} from={r.effective_date} />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {changes.length > 0 && (
        <ul className={listBox} aria-label="Open changes">
          {changes.map((c) => (
            <li key={c.id}>
              <Link to={`/builds/changes/${c.id}`} className="flex min-h-11 items-center justify-between gap-2 px-3 py-2 text-sm hover:text-accent">
                <span className="min-w-0 break-words">{c.name}</span>
                <ChangeBadge status={c.status} from={c.effective_date} />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {!doing && (
        <div className="flex flex-wrap gap-2">
          {!controlled && mayStart && <button type="button" className={button} onClick={() => setDoing("start")}><GitBranch size={15} /> Put under revision control</button>}
          {mayAsk && <button type="button" className={button} onClick={() => setDoing("ask")}><MessageSquarePlus size={15} /> Ask for a change</button>}
        </div>
      )}
      {doing === "start" && <StartRevisions busy={run.isPending} onCancel={() => setDoing(null)} onStart={(args) => run.mutate({ action: "start-revisions", args })} />}
      {doing === "ask" && <AskForChange busy={run.isPending} onCancel={() => setDoing(null)} onAsk={(args) => run.mutate({ action: "request-change", args })} />}
    </div>
  );
}

function StartRevisions({ busy, onStart, onCancel }: { busy: boolean; onStart: (args: Record<string, unknown>) => void; onCancel: () => void }) {
  const [rev, setRev] = useState("A");
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (rev.trim()) onStart({ rev: rev.trim() }); }}>
      <p className="text-sm text-muted">Its build as it is today becomes the first revision, in use from now. After that it changes only through a change somebody approves.</p>
      <label className="block space-y-1 text-sm"><span className="block text-muted">What today's revision is called</span><input className="input min-h-11 w-32" value={rev} maxLength={20} onChange={(e) => setRev(e.target.value)} /></label>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={button} onClick={onCancel}>Cancel</button>
        <button type="submit" className={primary} disabled={busy || !rev.trim()}>Put under revision control</button>
      </div>
    </form>
  );
}

export function AskForChange({ busy, onAsk, onCancel }: { busy: boolean; onAsk: (args: { title: string; reason?: string }) => void; onCancel: () => void }) {
  const [title, setTitle] = useState("");
  const [reason, setReason] = useState("");
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (title.trim()) onAsk({ title: title.trim(), ...(reason.trim() ? { reason: reason.trim() } : {}) }); }}>
      <FieldPack
        maxCols={1}
        items={[
          { need: fieldNeed("title", { control: "text", label: "What should change" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">What should change</span><input autoFocus className="input min-h-11 w-full" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></label> },
          { need: fieldNeed("reason", { control: "text", label: "Why" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">Why</span><textarea className="input w-full" rows={2} maxLength={5000} value={reason} onChange={(e) => setReason(e.target.value)} /></label> },
        ]}
      />
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={button} onClick={onCancel}>Cancel</button>
        <button type="submit" className={primary} disabled={busy || !title.trim()}>Ask for it</button>
      </div>
    </form>
  );
}
