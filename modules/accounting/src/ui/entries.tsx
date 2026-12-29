// The journal: posted entries, one entry with its lines, and posting by hand.
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Download, Plus, Trash2 } from "lucide-react";
import { errorSentence, Modal, MoneyInput, QueryError, RecordFormModal, SearchInput, useConfirm, useToast } from "@cobblr/platform-web";
import { dayHere, dayLabel } from "@cobblr/platform-contract/day";
import { roundMoneyAmount } from "@cobblr/platform-contract/money";
import type { Account, AccountingApi } from "./api.js";
import { DownloadButton, field, Labeled, money, primary, quiet, useBooksChanged } from "./shared.js";

const KINDS: Record<string, string> = { manual: "", reversal: "Reversal", invoice: "Invoice", bill: "Bill", credit: "Credit", payment: "Payment", refund: "Refund", exchange: "Exchange difference" };

export function JournalTab({ api, orgSlug, account, onClearAccount, onOpen }: { api: AccountingApi; orgSlug: string; account: Account | null; onClearAccount: () => void; onOpen: (id: string) => void }) {
  const [text, setText] = useState("");
  const [limit, setLimit] = useState(100);
  const [posting, setPosting] = useState(false);
  const q = useQuery({ queryKey: ["accounting", orgSlug, "entries", text, account?.id ?? "", limit], queryFn: () => api.entries({ q: text, account: account?.id, limit }) });
  const items = q.data?.items ?? [];
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {/* vocab-lint-ok: an entry number is a journal entry's own number, not a record of the workspace */}
        <div className="min-w-[min(100%,12rem)] flex-1"><SearchInput value={text} onChange={setText} placeholder="Find by memo or entry number" /></div>
        <DownloadButton api={api} path="/entries.csv" name="journal.csv"><Download size={14} /> CSV for this year</DownloadButton>
        <button type="button" className={primary} onClick={() => setPosting(true)}><Plus size={14} /> New entry</button>
      </div>
      {account && <p className="text-sm text-muted">Entries on {account.number} {account.name}. <button type="button" className="min-h-11 text-accent underline" onClick={onClearAccount}>Show all</button></p>}
      {q.isError && <QueryError what="the entries" onRetry={() => void q.refetch()} />}
      {q.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {q.data && !items.length && <p className="text-sm text-muted">{text || account ? "No entry matches." : "Nothing is posted yet. Post an entry by hand to start."}</p>}
      <ul className="divide-y divide-line rounded border border-line empty:hidden dark:divide-slate-800 dark:border-slate-700">
        {items.map((e) => (
          <li key={e.id}><button type="button" onClick={() => onOpen(e.id)} className="flex w-full items-start justify-between gap-3 px-3 py-2.5 text-left text-sm hover:bg-subtle dark:hover:bg-slate-800">
            <span className="min-w-0"><span className="block break-words">{e.memo || "No memo"}</span><span className="block text-xs text-muted">No. {e.number}, {dayLabel(e.entry_date)}{KINDS[e.kind] ? `, ${KINDS[e.kind]}` : ""}{e.reversed ? ", reversed" : ""}</span></span>
            <span className="shrink-0 tabular-nums">{money(e.amount, e.currency)}</span>
          </button></li>
        ))}
      </ul>
      {q.data && !q.data.complete && <button type="button" className={quiet} onClick={() => setLimit((n) => Math.min(1000, n + 200))} disabled={limit >= 1000}>{limit >= 1000 ? "Search to reach older entries" : `Show more of ${q.data.total?.toLocaleString()}`}</button>}
      {posting && <NewEntry api={api} orgSlug={orgSlug} onClose={() => setPosting(false)} />}
    </section>
  );
}

export function EntrySheet({ api, orgSlug, id, onOpen, onClose }: { api: AccountingApi; orgSlug: string; id: string; onOpen: (id: string) => void; onClose: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const changed = useBooksChanged(orgSlug);
  const q = useQuery({ queryKey: ["accounting", orgSlug, "entry", id], queryFn: () => api.entry(id), retry: 1 });
  const reverse = useMutation({
    mutationFn: () => api.reverseEntry(id, {}),
    onSuccess: (r) => { toast.success(`Reversed by entry ${r.number}`); changed(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const e = q.data;
  return (
    <Modal open onClose={onClose} title={e ? `Entry ${e.number}` : "Entry"} subtitle={e ? dayLabel(e.entry_date) : undefined} size="lg">
      {q.isError && <QueryError what="the entries" onRetry={() => void q.refetch()} />}
      {!e && !q.isError && <p className="text-sm text-muted">Loading…</p>}
      {e && (
        <div className="space-y-4">
          <p className="break-words text-sm">{e.memo}</p>
          <table className="w-full table-fixed text-sm">
            <thead><tr className="border-b border-line text-left text-xs text-muted dark:border-slate-700"><th className="w-1/2 py-1 font-normal">Account</th><th className="py-1 text-right font-normal">Debit</th><th className="py-1 text-right font-normal">Credit</th></tr></thead>
            <tbody>{e.lines.map((l) => (
              <tr key={l.id} className="border-b border-line align-top dark:border-slate-800">
                <td className="break-words py-2 pr-2"><span className="text-faint">{l.number}</span> {l.name}{l.memo && <span className="block text-xs text-muted">{l.memo}</span>}</td>
                <td className="break-words py-2 text-right tabular-nums">{l.debit ? money(l.debit, e.currency) : ""}</td>
                <td className="break-words py-2 text-right tabular-nums">{l.credit ? money(l.credit, e.currency) : ""}</td>
              </tr>))}</tbody>
          </table>
          {e.currency !== e.home_currency && <p className="text-xs text-muted">One {e.currency} counted as {e.fx_rate} {e.home_currency}.</p>}
          {e.reversed_by && <p className="text-sm">Reversed by <button type="button" className="min-h-11 text-accent underline" onClick={() => onOpen(e.reversed_by!.id)}>entry {e.reversed_by.number}</button>.</p>}
          {e.reverses_id && <p className="text-sm">Reverses <button type="button" className="min-h-11 text-accent underline" onClick={() => onOpen(e.reverses_id!)}>an earlier entry</button>.</p>}
          {!e.reversed_by && !e.reverses_id && (e.kind !== "manual" ? <p className="text-xs text-muted">Posted from what it is about. Correct it there and the entry follows.</p> : (
            <div className="space-y-1">
              <button type="button" className={quiet} disabled={reverse.isPending} onClick={async () => {
                if (await confirm({ title: `Reverse entry ${e.number}?`, message: "This posts the same lines on the other side, dated today. Both entries stay in the ledger.", confirmLabel: "Reverse" })) reverse.mutate();
              }}>Reverse this entry</button>
              <p className="text-xs text-muted">A posted entry never changes. Reverse it, then post the right one.</p>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

interface Draft { key: number; account: string; debit: number | null; credit: number | null }
let nextKey = 0;
const blank = (): Draft => ({ key: nextKey++, account: "", debit: null, credit: null });

function NewEntry({ api, orgSlug, onClose }: { api: AccountingApi; orgSlug: string; onClose: () => void }) {
  const toast = useToast();
  const changed = useBooksChanged(orgSlug);
  const accounts = useQuery({ queryKey: ["accounting", orgSlug, "accounts"], queryFn: () => api.accounts() });
  const settings = useQuery({ queryKey: ["accounting", orgSlug, "settings"], queryFn: () => api.settings() });
  const [memo, setMemo] = useState("");
  const [day, setDay] = useState(dayHere());
  const [lines, setLines] = useState<Draft[]>(() => [blank(), blank()]);
  const currency = settings.data?.currency ?? "USD";
  const set = (key: number, patch: Partial<Draft>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const sum = (k: "debit" | "credit") => roundMoneyAmount(lines.reduce((n, l) => n + (l[k] ?? 0), 0), currency);
  const off = roundMoneyAmount(sum("debit") - sum("credit"), currency);
  const used = lines.filter((l) => l.debit || l.credit);
  const ready = memo.trim() && used.length >= 2 && used.every((l) => l.account) && off === 0;
  const post = useMutation({
    mutationFn: () => api.postEntry({ date: day, memo: memo.trim(), lines: used.map((l) => ({ account: l.account, ...(l.debit ? { debit: l.debit } : { credit: l.credit ?? 0 }) })) }),
    onSuccess: (e) => { toast.success(`Entry ${e.number} posted`); changed(); onClose(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  // draft-not-kept: an entry is a few lines typed in one go, and it has to balance before it means anything.
  return (
    <RecordFormModal open onClose={onClose} title="New journal entry">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ready) post.mutate(); }}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_12rem]">
          <Labeled label="What it is for"><input autoFocus className={field} value={memo} maxLength={500} onChange={(e) => setMemo(e.target.value)} placeholder="March rent" /></Labeled>
          <Labeled label="Day"><input type="date" className={field} value={day} onChange={(e) => e.target.value && setDay(e.target.value)} /></Labeled>
        </div>
        <ul className="space-y-3">
          {lines.map((l, i) => (
            <li key={l.key} className="grid grid-cols-1 grid-cols-[1fr_1fr_auto] items-end gap-2 sm:grid-cols-[2fr_1fr_1fr_auto]">
              <div className="col-span-3 sm:col-span-1"><Labeled label={`Account ${i + 1}`}>
                <select className={field} value={l.account} onChange={(e) => set(l.key, { account: e.target.value })}>
                  <option value="">Choose an account</option>
                  {(accounts.data?.items ?? []).filter((a) => !a.archived && a.role !== "receivable" && a.role !== "payable").map((a) => <option key={a.id} value={a.id}>{a.number} {a.name}</option>)}
                </select>
              </Labeled></div>
              <Labeled label="Debit"><MoneyInput ariaLabel={`Debit on line ${i + 1}`} live storage="amount" currency={currency} value={l.debit} onCommit={(v) => set(l.key, { debit: v, ...(v ? { credit: null } : {}) })} className={field} /></Labeled>
              <Labeled label="Credit"><MoneyInput ariaLabel={`Credit on line ${i + 1}`} live storage="amount" currency={currency} value={l.credit} onCommit={(v) => set(l.key, { credit: v, ...(v ? { debit: null } : {}) })} className={field} /></Labeled>
              <button type="button" aria-label={`Remove line ${i + 1}`} title="Remove this line" disabled={lines.length <= 2} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} className="inline-flex h-11 w-11 items-center justify-center text-muted disabled:opacity-30"><Trash2 size={16} /></button>
            </li>
          ))}
        </ul>
        <button type="button" className={quiet} onClick={() => setLines((ls) => [...ls, blank()])}><Plus size={14} /> Add a line</button>
        <p role="status" className={"text-sm " + (off === 0 ? "text-muted" : "text-ember-700 dark:text-ember-300")}>
          {off === 0 ? `Balanced at ${money(sum("debit"), currency)}.` : `${off > 0 ? "Credits" : "Debits"} are ${money(Math.abs(off), currency)} short.`}
        </p>
        <div className="flex justify-end gap-2"><button type="button" className={quiet} onClick={onClose}>Cancel</button><button type="submit" className={primary} disabled={!ready || post.isPending}>Post</button></div>
      </form>
    </RecordFormModal>
  );
}
