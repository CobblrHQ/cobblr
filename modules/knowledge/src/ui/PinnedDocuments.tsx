// What a job was released against, at the point of work: the revision it keeps, and when a newer one has been
// released, the question and the two answers. Nothing shows for a record that was not released against a
// controlled document, so a shop that does not use them sees nothing of this.
import { useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { errorSentence, useCan, useToast } from "@cobblr/platform-web";
import type { KnowledgeApi, PinnedDocument } from "./api.js";
import { button, useAct } from "./shared.js";

export function PinnedDocuments({ api, slug, kind, id }: { api: KnowledgeApi; slug: string; kind: string; id: string }) {
  const q = useQuery({ queryKey: ["knowledge-pins", slug, kind, id], queryFn: () => api.pinsOn(kind, id), enabled: !!kind });
  const items = q.data?.items ?? [];
  if (!items.length) return null;
  return (
    <ul className="space-y-2" data-testid="pinned-documents" aria-label="Released against">
      {items.map((p) => <Pinned key={p.id} pin={p} kind={kind} id={id} />)}
    </ul>
  );
}

function Pinned({ pin, kind, id }: { pin: PinnedDocument; kind: string; id: string }) {
  const act = useAct();
  const toast = useToast();
  const may = useCan("knowledge:decide-drawing-change");
  const [reason, setReason] = useState("");
  const [bad, setBad] = useState(false);
  const decide = useMutation({
    mutationFn: (choice: "move" | "keep") => act("knowledge:decide-drawing-change", { kind, id }, { document: pin.entry_id, choice, reason }),
    onSuccess: (said) => { toast.success(said); setReason(""); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const name = `${pin.code ? `${pin.code} ` : ""}${pin.title}`;
  return (
    <li className={`rounded-lg border px-3 py-2 text-sm ${pin.newer ? "border-ember-400 bg-ember-50 dark:border-ember-700 dark:bg-ember-900/30" : "border-line dark:border-slate-700"}`}>
      <div className="flex min-h-11 flex-wrap items-center gap-2">
        <Link to={`/knowledge/revisions/${pin.revision_id}`} className="min-w-0 break-words hover:text-accent">{name}</Link>
        <span className="font-medium">Released on {pin.rev}</span>
      </div>
      {pin.decided && (
        <p className="text-xs text-muted">
          {pin.decided.decision === "keep" ? `Carrying on with ${pin.rev}` : `Moved to ${pin.rev}`}{pin.decided.by_name ? `, said by ${pin.decided.by_name}` : ""}{pin.decided.reason ? `: ${pin.decided.reason}` : ""}.
        </p>
      )}
      {pin.newer && (
        <div className="mt-1 space-y-2" role="alert">
          <p className="font-medium text-ember-700 dark:text-ember-300">{pin.sentence}</p>
          {may ? (
            <>
              <label className="block text-xs text-muted">Why (needed to carry on with {pin.rev})
                <input className="mt-1 block min-h-11 w-full rounded border border-line bg-transparent px-2 dark:border-slate-700" value={reason} onChange={(e) => { setReason(e.target.value); setBad(false); }} aria-invalid={bad} />
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={button} disabled={decide.isPending} onClick={() => decide.mutate("move")}>Move to {pin.newer.rev}</button>
                <button type="button" className={button} disabled={decide.isPending} onClick={() => (reason.trim() ? decide.mutate("keep") : setBad(true))}>Carry on with {pin.rev}</button>
              </div>
              {bad && <p role="alert" className="text-xs text-ember-700 dark:text-ember-300">Say why: the reason is kept with your name.</p>}
            </>
          ) : <p className="text-xs text-muted">Someone allowed to decide about a drawing change has to answer before the next step starts.</p>}
        </div>
      )}
    </li>
  );
}
