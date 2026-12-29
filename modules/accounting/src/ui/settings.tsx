// Where the books are kept, and the periods that close once they are reported.
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { errorSentence, Modal, QueryError, SegmentedChoice, useConfirm, useToast } from "@cobblr/platform-web";
import { dayLabel } from "@cobblr/platform-contract/day";
import type { AccountingApi, Period, Settings } from "./api.js";
import { OpeningSection } from "./opening.js";
import { BanksSection } from "./payables.js";
import { field, Labeled, primary, quiet, useBooksChanged } from "./shared.js";

const STATUS = { open: "Open", closed: "Closed", locked: "Locked" } as const;

export function SettingsTab({ api, orgSlug, settings }: { api: AccountingApi; orgSlug: string; settings: Settings }) {
  const toast = useToast();
  const confirm = useConfirm();
  const changed = useBooksChanged(orgSlug);
  const [adding, setAdding] = useState(false);
  const fail = (e: unknown) => toast.error(errorSentence(e));
  const books = useMutation({ mutationFn: (to: Parameters<AccountingApi["saveSettings"]>[0]) => api.saveSettings(to), onSuccess: (r) => { toast.success(r.books === "cobblr" ? `The books are kept in Cobblr from ${dayLabel(r.starts_on)}` : "Posting is off"); changed(); }, onError: fail });
  const periods = useQuery({ queryKey: ["accounting", orgSlug, "periods"], queryFn: () => api.periods() });
  const set = useMutation({ mutationFn: (p: { id: string; status: Period["status"] }) => api.setPeriod(p.id, p.status), onSuccess: (p) => { toast.success(`${p.name} is ${p.status}`); changed(); }, onError: fail });
  const remove = useMutation({ mutationFn: (id: string) => api.removePeriod(id), onSuccess: () => { toast.success("Period removed"); changed(); }, onError: fail });
  return (
    <section className="space-y-6">
      <div className="space-y-2">
        <h2 className="text-sm font-semibold">Where the books are kept</h2>
        <SegmentedChoice stack label="Where the books are kept" value={settings.books} disabled={books.isPending} onChange={(b) => books.mutate({ books: b })} options={[
          { value: "cobblr", label: "In Cobblr", hint: "Entries are posted here." },
          { value: "elsewhere", label: "In another program", hint: "Nothing is posted here. What was posted before stays readable." },
        ]} />
        {/* DRAFT-OK: keyed on the saved day, so a day saved elsewhere starts the field again */}
        <div className="max-w-xs"><Labeled label="The books start on"><input key={settings.starts_on} type="date" className={field} defaultValue={settings.starts_on} disabled={books.isPending} onBlur={(e) => { if (e.target.value && e.target.value !== settings.starts_on) books.mutate({ starts_on: e.target.value }, { onError: () => { e.target.value = settings.starts_on; } }); }} /></Labeled></div>
        <p className="text-sm text-muted">Invoices and payments from before this day belong in the opening balances, so they are not posted. Once an entry is posted, the starting day stays.</p>
      </div>
      <OpeningSection api={api} orgSlug={orgSlug} startsOn={settings.starts_on} />
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-sm font-semibold">Periods</h2><button type="button" className={quiet} onClick={() => setAdding(true)}><Plus size={14} /> Add a period</button></div>
        <p className="text-sm text-muted">Close a period once you have reported it, and nothing can be dated into it. Days in no period stay open.</p>
        {periods.isError && <QueryError what="the periods" onRetry={() => void periods.refetch()} />}
        <ul className="divide-y divide-line rounded border border-line empty:hidden dark:divide-slate-800 dark:border-slate-700">
          {periods.data?.items.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="min-w-0"><span className="block break-words">{p.name}</span><span className="block text-xs text-muted">{dayLabel(p.starts_on)} to {dayLabel(p.ends_on)}, {STATUS[p.status]}</span></span>
              <span className="flex flex-wrap gap-2">
                {p.status === "open" && <button type="button" className={quiet} disabled={set.isPending} onClick={() => set.mutate({ id: p.id, status: "closed" })}>Close</button>}
                {p.status === "open" && <button type="button" className={quiet} disabled={remove.isPending} onClick={async () => { if (await confirm({ title: `Remove ${p.name}?`, message: "Its entries stay in the ledger.", confirmLabel: "Remove" })) remove.mutate(p.id); }}>Remove</button>}
                {p.status === "closed" && <button type="button" className={quiet} disabled={set.isPending} onClick={() => set.mutate({ id: p.id, status: "open" })}>Reopen</button>}
                {p.status === "closed" && <button type="button" className={quiet} disabled={set.isPending} onClick={async () => { if (await confirm({ title: `Lock ${p.name}?`, message: "A locked period can never be reopened, by anyone.", confirmLabel: "Lock", destructive: true })) set.mutate({ id: p.id, status: "locked" }); }}>Lock</button>}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <BanksSection api={api} orgSlug={orgSlug} />
      {adding && <AddPeriod api={api} orgSlug={orgSlug} onClose={() => setAdding(false)} />}
    </section>
  );
}

function AddPeriod({ api, orgSlug, onClose }: { api: AccountingApi; orgSlug: string; onClose: () => void }) {
  const toast = useToast();
  const changed = useBooksChanged(orgSlug);
  const [name, setName] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const save = useMutation({ mutationFn: () => api.addPeriod({ name: name.trim(), starts_on: from, ends_on: to }), onSuccess: () => { toast.success("Period added"); changed(); onClose(); }, onError: (e) => toast.error(errorSentence(e)) });
  return (
    <Modal open onClose={onClose} title="Add a period" size="sm">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <Labeled label="Name"><input autoFocus className={field} value={name} maxLength={80} placeholder="March 2026" onChange={(e) => setName(e.target.value)} /></Labeled>
        <Labeled label="First day"><input type="date" className={field} value={from} onChange={(e) => setFrom(e.target.value)} /></Labeled>
        <Labeled label="Last day"><input type="date" className={field} value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></Labeled>
        <div className="flex justify-end gap-2"><button type="button" className={quiet} onClick={onClose}>Cancel</button><button type="submit" className={primary} disabled={!name.trim() || !from || !to || save.isPending}>Add</button></div>
      </form>
    </Modal>
  );
}
