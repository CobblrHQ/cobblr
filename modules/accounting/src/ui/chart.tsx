// The chart of accounts, and one account's sheet.
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { ContributedDetailPanels, CustomFieldsPanel, editOf, errorSentence, RecordFormModal, useConfirm, useRecordAsOpened, useRoleAtLeast, useToast } from "@cobblr/platform-web";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import type { Account, AccountingApi, AccountType } from "./api.js";
import { field, Labeled, money, primary, quiet, useBooksChanged } from "./shared.js";

export const TYPE_NAMES: Array<{ type: AccountType; one: string; many: string }> = [
  { type: "asset", one: "Asset", many: "Assets" }, { type: "liability", one: "Liability", many: "Liabilities" }, { type: "equity", one: "Equity", many: "Equity" },
  { type: "income", one: "Income", many: "Income" }, { type: "expense", one: "Expense", many: "Expenses" },
];

export function ChartTab({ accounts, currency, onOpen, onNew }: { accounts: Account[]; currency: string; onOpen: (id: string) => void; onNew: () => void }) {
  const [archived, setArchived] = useState(false);
  const shown = accounts.filter((a) => archived || !a.archived);
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="inline-flex min-h-11 items-center gap-2 text-sm text-muted"><input type="checkbox" className="accent-cobble-600" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Show archived</label>
        <button type="button" className={primary} onClick={onNew}><Plus size={14} /> New account</button>
      </div>
      {TYPE_NAMES.map(({ type, many }) => {
        const rows = shown.filter((a) => a.type === type);
        return rows.length === 0 ? null : (
          <div key={type}>
            <h2 className="border-b border-line pb-1 text-xs uppercase tracking-widest text-muted dark:border-slate-700">{many}</h2>
            <ul>{rows.map((a) => (
              <li key={a.id}><button type="button" onClick={() => onOpen(a.id)} className="flex min-h-11 w-full items-center justify-between gap-3 border-b border-line py-1.5 text-left text-sm hover:bg-subtle dark:border-slate-800 dark:hover:bg-slate-800">
                <span className={"min-w-0 break-words" + (a.parent_id ? " pl-4" : "")}><span className="tabular-nums text-faint">{a.number}</span> {a.name}{a.archived ? <span className="text-faint"> (archived)</span> : null}</span>
                <span className="shrink-0 tabular-nums">{a.balance ? money(a.balance, currency) : ""}</span>
              </button></li>))}</ul>
          </div>
        );
      })}
    </section>
  );
}

export function AccountSheet({ api, orgSlug, account: shown, accounts, onEntries, onClose }: { api: AccountingApi; orgSlug: string; account: Account | null; accounts: Account[]; onEntries: (id: string) => void; onClose: () => void }) {
  const account = useRecordAsOpened(shown ?? undefined);
  const mayEdit = useRoleAtLeast(ADMIN_TIER);
  const toast = useToast();
  const confirm = useConfirm();
  const changed = useBooksChanged(orgSlug);
  const [number, setNumber] = useState(account?.number ?? "");
  const [name, setName] = useState(account?.name ?? "");
  const [type, setType] = useState<AccountType>(account?.type ?? "expense");
  const [parent, setParent] = useState(account?.parent_id ?? "");
  const [notes, setNotes] = useState(account?.notes ?? "");
  const done = (said: string) => { toast.success(said); changed(); onClose(); };
  const fail = (e: unknown) => toast.error(errorSentence(e));
  const save = useMutation({
    mutationFn: async () => {
      const body = { number: number.trim(), name: name.trim(), type, parent_id: parent || null, notes: notes.trim() || null };
      if (account) await api.updateAccount(account.id, editOf(account, body)); else await api.createAccount(body);
    },
    onSuccess: () => done(account ? "Account saved" : "Account added"), onError: fail,
  });
  const archive = useMutation({ mutationFn: () => api.updateAccount(account!.id, editOf(account, { archived: !account!.archived })), onSuccess: () => done(account!.archived ? "Account in use again" : "Account archived"), onError: fail });
  const remove = useMutation({ mutationFn: () => api.deleteAccount(account!.id), onSuccess: () => done("Account deleted"), onError: fail });
  const setCustom = useMutation({ mutationFn: (m: Record<string, unknown>) => api.updateAccount(account!.id, editOf(account, { metadata: m })), onSuccess: changed, onError: fail });
  // draft-not-kept: an account is a number, a name and a type.
  return (
    <RecordFormModal open onClose={onClose} title={account ? `${account.number} ${account.name}` : "New account"}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Labeled label="Number"><input autoFocus={!account} className={field} value={number} maxLength={20} onChange={(e) => setNumber(e.target.value)} /></Labeled>
          <Labeled label="Name"><input className={field} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></Labeled>
          <Labeled label="Type"><select className={field} value={type} disabled={!!account?.role} onChange={(e) => { setType(e.target.value as AccountType); setParent(""); }}>{TYPE_NAMES.map((t) => <option key={t.type} value={t.type}>{t.one}</option>)}</select></Labeled>
          <Labeled label="Sits under"><select className={field} value={parent} onChange={(e) => setParent(e.target.value)}><option value="">Nothing</option>{accounts.filter((a) => a.type === type && a.id !== account?.id && !a.archived).map((a) => <option key={a.id} value={a.id}>{a.number} {a.name}</option>)}</select></Labeled>
        </div>
        <Labeled label="Notes"><textarea className={field} rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} /></Labeled>
        {account?.role && <p className="text-xs text-muted">Cobblr posts to this account by itself. Rename or renumber it freely; it can't be removed.</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {account && <button type="button" className={quiet} onClick={() => onEntries(account.id)}>See its entries</button>}
          {mayEdit && account && !account.role && <button type="button" className={quiet} disabled={archive.isPending} onClick={() => archive.mutate()}>{account.archived ? "Use again" : "Archive"}</button>}
          {mayEdit && account && !account.role && <button type="button" className={quiet} disabled={remove.isPending} onClick={async () => {
            if (await confirm({ title: `Delete ${account.number} ${account.name}?`, message: "Only an account with no entries can be deleted.", confirmLabel: "Delete", destructive: true })) remove.mutate();
          }}>Delete</button>}
          {mayEdit && <button type="submit" className={primary} disabled={!number.trim() || !name.trim() || save.isPending}>{account ? "Save" : "Add"}</button>}
        </div>
      </form>
      {account && <CustomFieldsPanel entityKind="accounting:account" entityId={account.id} values={account.metadata ?? {}} onCommit={(k, v) => setCustom.mutate({ [k]: v })} />}
      {account && <ContributedDetailPanels target="accounting:account" ctx={{ slug: orgSlug, entityId: account.id, entityTitle: account.name }} />}
    </RecordFormModal>
  );
}
