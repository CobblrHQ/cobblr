// accounting UI, mounted at /accounting: the reports, the journal, the chart
// of accounts and the settings. The books are for the admin tier; a member who
// opens the page is told so.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Landmark } from "lucide-react";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { QueryError, usePageTitle, useRecordInPath, useRoleAtLeast } from "@cobblr/platform-web";
import { AccountingApi } from "./api.js";
import { AccountSheet, ChartTab } from "./chart.js";
import { EntrySheet, JournalTab } from "./entries.js";
import { ItemSheet, OpenTab } from "./open.js";
import { PayablesTab } from "./payables.js";
import { ReportsTab } from "./reports.js";
import { SettingsTab } from "./settings.js";

export const navItems = [{ label: "Accounting", path: "/accounting", icon: Landmark }];

interface Props { orgSlug: string; getToken: () => string | null }
const TABS = [["reports", "Reports"], ["receivable", "Customers"], ["payable", "Vendors"], ["journal", "Journal"], ["accounts", "Accounts"], ["settings", "Settings"]] as const;
type Tab = (typeof TABS)[number][0];

export function AccountingUI(props: Props) {
  usePageTitle("Accounting");
  const mayRead = useRoleAtLeast(ADMIN_TIER);
  return (
    <div className="max-w-4xl space-y-4">
      <h1 className="page-title border-b border-line pb-3 font-display text-2xl font-extrabold text-content dark:border-slate-700 dark:text-mortar-100">accounting</h1>
      {mayRead ? <Books {...props} /> : <p className="text-sm text-muted">The books are open to this workspace's admins. Ask one of them if you need a figure from here.</p>}
    </div>
  );
}

function Books({ orgSlug, getToken }: Props) {
  const api = new AccountingApi(orgSlug, getToken);
  const navigate = useNavigate();
  const [accountId, openAccount] = useRecordInPath("accounting", { sub: "accounts" });
  const [entryId, openEntry] = useRecordInPath("accounting", { sub: "entries" });
  const [itemId, openItem] = useRecordInPath("accounting", { sub: "items" });
  const [tab, setTab] = useState<Tab>(accountId ? "accounts" : entryId ? "journal" : itemId ? "receivable" : "reports");
  const [creating, setCreating] = useState(false);
  const [onlyAccount, setOnlyAccount] = useState<string | null>(null);
  const accounts = useQuery({ queryKey: ["accounting", orgSlug, "accounts"], queryFn: () => api.accounts() });
  const settings = useQuery({ queryKey: ["accounting", orgSlug, "settings"], queryFn: () => api.settings() });
  const all = accounts.data?.items ?? [];
  const opened = accountId ? all.find((a) => a.id === accountId) : undefined;
  const entriesOf = (id: string) => { navigate("/accounting"); setOnlyAccount(id); setTab("journal"); };
  if (accounts.isError || settings.isError) return <QueryError what="the books" onRetry={() => { void accounts.refetch(); void settings.refetch(); }} />;
  if (!accounts.data || !settings.data) return <p className="text-sm text-muted">Loading…</p>;
  return (
    <>
      <div role="tablist" aria-label="Accounting" className="flex gap-1 overflow-x-auto border-b border-line dark:border-slate-700">
        {TABS.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={"min-h-11 shrink-0 border-b-2 px-3 text-sm " + (tab === id ? "border-cobble-600 font-medium text-content dark:text-mortar-100" : "border-transparent text-muted")}>{label}</button>
        ))}
      </div>
      {settings.data.books === "elsewhere" && tab !== "settings" && <p role="status" className="rounded bg-subtle px-3 py-2 text-sm dark:bg-slate-800">This workspace keeps its books in another program, so nothing new is posted here.</p>}
      {tab === "reports" && <ReportsTab api={api} orgSlug={orgSlug} onAccount={entriesOf} />}
      {tab === "receivable" && <OpenTab key={tab} api={api} orgSlug={orgSlug} side={tab} onItem={openItem} />}
      {tab === "payable" && <PayablesTab api={api} orgSlug={orgSlug} onItem={openItem} />}
      {tab === "journal" && <JournalTab api={api} orgSlug={orgSlug} account={all.find((a) => a.id === onlyAccount) ?? null} onClearAccount={() => setOnlyAccount(null)} onOpen={openEntry} />}
      {tab === "accounts" && <ChartTab accounts={all} currency={settings.data.currency} onOpen={openAccount} onNew={() => setCreating(true)} />}
      {tab === "settings" && <SettingsTab api={api} orgSlug={orgSlug} settings={settings.data} />}
      {creating && <AccountSheet api={api} orgSlug={orgSlug} account={null} accounts={all} onEntries={entriesOf} onClose={() => setCreating(false)} />}
      {opened && <AccountSheet key={opened.id} api={api} orgSlug={orgSlug} account={opened} accounts={all} onEntries={entriesOf} onClose={() => openAccount(null)} />}
      {accountId && !opened && <p className="text-sm text-muted">There is no account at this address. It may have been deleted.</p>}
      {itemId && <ItemSheet key={itemId} api={api} orgSlug={orgSlug} id={itemId} onItem={openItem} onEntry={openEntry} onClose={() => openItem(null)} />}
      {entryId && <EntrySheet key={entryId} api={api} orgSlug={orgSlug} id={entryId} onOpen={openEntry} onClose={() => openEntry(null)} />}
    </>
  );
}

export default AccountingUI;
