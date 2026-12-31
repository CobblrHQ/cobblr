// The customer already on file under a name being typed, and the names that are
// on file more than once, with the way to make copies one customer.

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, SegmentedChoice, useConfirm, useToast } from "@cobblr/platform-web";
import { customerTellsApart, sameCustomerName } from "@cobblr/platform-contract/customer-choice";
import { countOf } from "@cobblr/platform-contract/plural";
import type { CustomerSummary, SalesApi, SameName } from "./api.js";

/** Customers on file under this name, once the typing pauses. */
export function useOnFile(api: SalesApi, name: string, on = true): CustomerSummary[] {
  // The search reads the letters as they are, so a doubled space would find nobody.
  const typed = name.replace(/\s+/g, " ").trim();
  // DRAFT-OK: not a record's value; the effect below follows every change
  const [q, setQ] = useState(typed);
  useEffect(() => {
    const t = setTimeout(() => setQ(typed), 250);
    return () => clearTimeout(t);
  }, [typed]);
  const found = useQuery({ queryKey: ["sales-customers", "on-file", q], queryFn: () => api.listCustomers({ q, limit: 50 }), enabled: on && q.length > 1 });
  return on && name.trim() ? (found.data?.items ?? []).filter((c) => sameCustomerName(c.name, name)) : [];
}

const about = (c: CustomerSummary) => [c.email, c.phone, countOf(c.order_count, "order")].filter(Boolean).join(", ");

export function OnFile({ customers, onUse }: { customers: CustomerSummary[]; onUse?: (c: CustomerSummary) => void }) {
  if (!customers.length) return null;
  return (
    <div role="status" data-testid="customer-on-file" className="space-y-1 text-xs text-muted">
      <p>{customers.length === 1 ? "Already on file:" : `${customers.length} customers on file have this name:`}</p>
      <ul className="max-h-48 space-y-1 overflow-auto">
        {customers.map((c) => (
          <li key={c.id}>
            {onUse
              ? <button type="button" onClick={() => onUse(c)} className="min-h-11 w-full rounded border border-line px-3 py-2 text-left text-sm text-content hover:bg-subtle dark:border-slate-700 dark:text-mortar-100 dark:hover:bg-slate-800">Use {c.name}<span className="block break-words text-xs text-muted">{about(c)}</span></button>
              : <span className="break-words">{c.name}, {about(c)}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Names held by more than one customer. Nothing is merged until somebody picks who stays and says yes. */
export function SameNames({ api, onChanged }: { api: SalesApi; onChanged: () => void }) {
  const qc = useQueryClient();
  const found = useQuery({ queryKey: ["sales-customers", "same-name"], queryFn: () => api.sameNames() });
  const [open, setOpen] = useState(false);
  if (!found.data?.total) return null;
  const done = () => { void qc.invalidateQueries({ queryKey: ["sales-customers"] }); onChanged(); };
  return (
    <div data-testid="same-name-customers" className="space-y-2 rounded border border-line p-3 dark:border-slate-700">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-content dark:text-mortar-100">{found.data.total === 1 ? "One name is on file more than once." : `${found.data.total} names are on file more than once.`}</p>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="min-h-11 rounded border border-line px-3 text-xs dark:border-slate-600">{open ? "Hide" : "Look at them"}</button>
      </div>
      {open && <ul className="space-y-3">{found.data.groups.map((g) => <Group key={g.customers.map((c) => c.id).join()} api={api} group={g} onDone={done} />)}</ul>}
      {open && found.data.total > found.data.groups.length && <p className="text-xs text-muted">Showing {found.data.groups.length} of {found.data.total}. The rest show as these are settled.</p>}
    </div>
  );
}

type Part = "keep" | "same" | "other";
const PARTS: Array<{ value: Part; label: string }> = [{ value: "keep", label: "Keep" }, { value: "same", label: "Same customer" }, { value: "other", label: "Someone else" }];

function Group({ api, group, onDone }: { api: SalesApi; group: SameName; onDone: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const most = [...group.customers].sort((a, b) => b.order_count - a.order_count)[0]!;
  const [keep, setKeep] = useState(most.id);
  const [copies, setCopies] = useState<Set<string>>(new Set());
  // One is kept, always: choosing another gives it up, choosing something else for it changes nothing.
  const choose = (id: string, part: Part) => {
    if (part === "keep") setKeep(id);
    if (id !== keep || part === "keep") setCopies((had) => { const next = new Set(had); if (part === "same") next.add(id); else next.delete(id); return next; });
  };
  const chosen = [...copies].filter((id) => id !== keep);
  const merge = useMutation({
    mutationFn: () => api.mergeCustomers(keep, chosen),
    onSuccess: (r) => {
      onDone();
      toast.action(r.summary, { actionLabel: "Undo", duration: 12000, onAction: async () => {
        // UNDO: refused by the server when the kept customer was changed since; orders made later stay with it.
        try { await api.undoMergeCustomers(r.kept.id, r.merge_id); toast.success("The customers are apart again."); } catch (e) { toast.error(errorSentence(e)); }
        onDone();
      } });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const ask = async () => {
    if (await confirm({ title: `Merge ${countOf(chosen.length, "customer")} into ${group.name}?`, message: "Their orders, contacts, addresses and notes move to the one you keep. You can undo it.", confirmLabel: "Merge" })) merge.mutate();
  };
  return (
    <li className="space-y-2">
      <p className="text-sm font-medium text-content dark:text-mortar-100">{group.name}</p>
      <ul className="space-y-1">
        {group.customers.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded border border-line px-3 py-2 text-xs dark:border-slate-700">
            <span className="min-w-0 flex-1 break-words text-muted">{customerTellsApart(c)}, {countOf(c.order_count, "order")}</span>
            <SegmentedChoice label={`${customerTellsApart(c)}: what to do`} options={PARTS} value={keep === c.id ? "keep" : copies.has(c.id) ? "same" : "other"} onChange={(part) => choose(c.id, part)} />
          </li>
        ))}
      </ul>
      <button type="button" disabled={!chosen.length || merge.isPending} onClick={() => void ask()} className="min-h-11 rounded bg-cobble-600 px-3 text-xs text-white disabled:opacity-50">{merge.isPending ? "Merging…" : "Merge into the one kept"}</button>
    </li>
  );
}
