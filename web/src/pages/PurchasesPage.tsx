import { lineFigures, lineAmount } from "./purchase-line-figures";
import { useRecordAsOpened, SelectBox, OnceQuiet, entityInitial, useCloseToOrigin, RecordFormModal, NewItemMenu, CurrencyPicker, MoneyTotalNotice, useMoneyCurrency, BulkActionBar, BulkSetField, useTickedRows, ChoiceCombobox, CustomFieldsPanel, EditSelect, EntityActionsBar, EntityThumb, FieldPack, LabeledField, Modal, editFieldItem, moneyFieldItem, fieldNeed, useToast, useConfirm, usePageTitle, usePageWidth, SearchInput, CollectionHeader, HEADER_CONTROL, headerButton, PhoneRecordList, usePhoneLayout, useRecordEdits, editOf, undoStepsOf, useRunIssuedUndo, CreateDraftNote, useCreateDraft, useListSearch, PrintFormButton } from "@cobblr/platform-web";
import { formatUnitPrice } from "@cobblr/platform-contract/money";
// /purchases — list of orders with a detail modal that shows the
// order's line items. Same overall shape as MachinesPage /
// AssetsPage. Order items live inside the detail modal (they're a
// child collection, not their own top-level entity).

import { lineReceivedSentence } from "@cobblr/platform-contract/line-units";
import { OrderLineScanIn } from "../components/OrderLineUnits";
import { usePurchaseLineActions } from "./purchaseLineActions";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate, useParams, Link } from "react-router-dom";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Plus, Receipt, Store, Trash2, Upload } from "lucide-react";
import { api, type Order, type OrderItem, type OrderSummary, type VendorSummary, getToken } from "../lib/api";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { roleSatisfies } from "@cobblr/platform-contract/org-roles";
import { formatStoredMoney, linesTotalLabel, fieldCurrency } from "@cobblr/platform-contract/money";
import { useFieldPresentation } from "../lib/useFieldPresentation";
import { useDetailRoute } from "../lib/useDetailRoute";
import { ReceiptSourceViewer } from "../components/ReceiptSourceViewer";
import { QueryError } from "../components/QueryError";
import { ModuleInstanceChooser, namedInstances } from "../components/ModuleInstanceChooser";
import { ModulePurposeHint } from "../components/ModulePurposeHint";
import { usePublishChatContext, useAskCobbAboutSelection } from "../lib/chat-context";
import { ContributedDetailPanels } from "../panels/registry";
import { receiptGroupSummary } from "./receiptLabel";
import { ReceiptAddressChip } from "../components/ReceiptAddressChip";
import { UnconfirmedReceiptsBanner } from "./UnconfirmedReceipts";
import { OrderReturns } from "./OrderReturns";
import { ImportOrdersModal } from "./ImportOrdersModal";
import { AddOrderLine, AddToStockChoice, AddTrackingSheet, OrderLineControls, ScanToReceive } from "./OrderLines";
import { OrderPageStatus } from "../features/purchases/orderPageStatus";
import { dayLabel } from "@cobblr/platform-contract/day";
import { RECORD_NOTES_MAX } from "@cobblr/platform-contract/record-limits";
import { safeHref } from "@cobblr/platform-contract/safe-href";
import { errorSentence } from "@cobblr/platform-web";

function fmtOrderDate(d: string | null): string | null {
  if (!d) return null;
  return dayLabel(d);
}

/** An order's amounts are kept in the currency's main unit. */
const money = (v: string | number | null | undefined, currency?: string): string | null => formatStoredMoney(v, "amount", { currency });

type SortKey = "vendor" | "ordered_at" | "arrived_at" | "total" | "status" | "items";
const STATUS_ORDER: Record<Order["status"], number> = {
  planned: 0,
  ordered: 1,
  "in-transit": 2,
  arrived: 3,
  cancelled: 4,
};
function sortOrders(list: Order[], sort: { key: SortKey; dir: "asc" | "desc" }): Order[] {
  const dir = sort.dir === "asc" ? 1 : -1;
  const val = (o: Order): string | number => {
    switch (sort.key) {
      case "vendor":
        return (o.vendor ?? "").toLowerCase();
      case "ordered_at":
        return o.ordered_at ?? "";
      case "arrived_at":
        return o.arrived_at ?? "";
      case "total":
        return o.total ? Number(o.total) : -1;
      case "status":
        return STATUS_ORDER[o.status];
      case "items":
        return o.item_count ?? 0;
    }
  };
  return [...list].sort((a, b) => {
    const av = val(a);
    const bv = val(b);
    if (av < bv) return -dir;
    if (av > bv) return dir;
    return 0;
  });
}
function orderHasReceipt(o: Order): boolean {
  return typeof (o.metadata as Record<string, unknown> | null)?.receipt_file_id === "string";
}

function VendorChip({ name }: { name: string | null }) {
  if (!name) return <span className="text-faint">—</span>;
  const initial = entityInitial(name);
  return (
    <span className="inline-flex items-center gap-2 min-w-0">
      <span className="grid place-items-center w-5 h-5 rounded bg-accent/85 text-[10px] font-bold text-mortar-50 dark:text-slate-900 shrink-0">
        {initial}
      </span>
      <span className="truncate text-content dark:text-mortar-100 font-medium">{name}</span>
    </span>
  );
}

// Spend insights derived entirely from the orders already loaded — no extra
// fetch. Single-hue bars (brand accent) with the value always labelled, so the
// bar is a quick shape read and the number stays exact.
function PurchasesInsights({ summary }: { summary: OrderSummary }) {
  if (summary.spend <= 0) return null;

  const now = new Date();
  const months = Array.from({ length: 6 }, (_, idx) => {
    const d = new Date(now.getFullYear(), now.getMonth() - (5 - idx), 1);
    return {
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
      label: d.toLocaleDateString(undefined, { month: "short" }),
    };
  });
  const monthTotals: Record<string, number> = Object.fromEntries(summary.by_month.map((m) => [m.month, m.spend]));
  const topVendors = summary.top_vendors.map((v) => [v.vendor ?? "(no vendor)", v.spend] as const);
  const maxMonth = Math.max(1, ...months.map((m) => monthTotals[m.key] ?? 0));
  const maxVendor = Math.max(1, ...topVendors.map(([, v]) => v));
  const head = "text-[10px] uppercase tracking-widest text-accent";
  const card = "rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 p-4";

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      <div className={card}>
        <div className={head}>spend, last 6 months</div>
        <div className="flex items-end gap-2 h-28 mt-3">
          {months.map((m) => {
            const total = monthTotals[m.key] ?? 0;
            return (
              <div
                key={m.key}
                className="flex-1 flex flex-col items-center gap-1 h-full justify-end"
                title={`${m.label}: ${money(total) ?? money(0)}`}
              >
                <span className="text-[9px] font-mono text-faint">{total > 0 ? money(Math.round(total)) : ""}</span>
                <div
                  className="w-full rounded-t bg-accent/80"
                  style={{ height: `${Math.round((total / maxMonth) * 100)}%`, minHeight: total > 0 ? 3 : 0 }}
                />
                <span className="text-[9px] text-faint">{m.label}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div className={card}>
        <div className={head}>top vendors by spend</div>
        <div className="space-y-2 mt-3">
          {topVendors.map(([name, val]) => (
            <div key={name}>
              <div className="flex justify-between text-xs mb-0.5">
                <span className="truncate text-content dark:text-mortar-100">{name}</span>
                <span className="font-mono text-muted shrink-0 ml-2">{money(val)}</span>
              </div>
              <div className="h-2 rounded bg-subtle dark:bg-slate-800 overflow-hidden">
                <div className="h-full bg-accent/80 rounded" style={{ width: `${Math.round((val / maxVendor) * 100)}%` }} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function StatCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 px-3.5 py-2.5">
      <div className="text-[10px] uppercase tracking-widest text-faint dark:text-slate-500">{label}</div>
      <div className="text-lg font-bold text-content dark:text-mortar-100 leading-tight mt-0.5">{value}</div>
      {hint && <div className="text-[10px] text-faint mt-0.5">{hint}</div>}
    </div>
  );
}

function SortTh({
  label,
  sortKey,
  sort,
  onSort,
  align = "left",
}: {
  label: string;
  sortKey: SortKey;
  sort: { key: SortKey; dir: "asc" | "desc" };
  onSort: (k: SortKey) => void;
  align?: "left" | "right";
}) {
  const active = sort.key === sortKey;
  return (
    <th className={`px-3 py-2 ${align === "right" ? "text-right" : "text-left"}`}>
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`inline-flex items-center gap-1 hover:text-content dark:hover:text-mortar-100 transition ${
          align === "right" ? "w-full justify-end" : ""
        } ${active ? "text-content dark:text-mortar-100" : ""}`}
      >
        {label}
        <span className={active ? "" : "opacity-0"}>{sort.dir === "asc" ? "▲" : "▼"}</span>
      </button>
    </th>
  );
}

const STATUSES: Order["status"][] = ["planned", "ordered", "in-transit", "arrived", "cancelled"];

export function PurchasesPage() {
  usePageTitle("Purchases");
  // A wide table is the page here, so it gets the screen.
  usePageWidth("wide");
  const { activeSlug, activeOrg } = useActiveOrg();
  const navigate = useNavigate();
  const closeOrder = useCloseToOrigin("/purchases");
  const { id, vendorId } = useParams<{ id?: string; vendorId?: string }>();

  // Kept with this page in the history, so Back from a record finds the list as it was left (#4115, useListSearch).
  const [query, setQuery] = useListSearch("q");
  const [statusParam, setStatusParam] = useListSearch("status");
  const statusFilter = statusParam as "" | Order["status"];
  const setStatusFilter = (s: "" | Order["status"]) => setStatusParam(s);
  // The search goes to the server, so it finds an order that is not on the
  // first page; typed a moment before it is asked.
  // search-not-kept: the debounced copy of the search kept with the page (q) above.
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);
  // Every key starts ["orders", slug], so what refreshed the list before
  // still refreshes the pages and the figures.
  const orders = useInfiniteQuery({
    queryKey: ["orders", activeSlug, "pages", statusFilter, search],
    queryFn: ({ pageParam }) => api.listOrders(activeSlug, undefined, { status: statusFilter || undefined, q: search || undefined, cursor: pageParam, limit: 200 }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: !!activeSlug,
  });
  const summaryAll = useQuery({
    queryKey: ["orders", activeSlug, "summary", "", ""],
    queryFn: () => api.orderSummary(activeSlug),
    enabled: !!activeSlug,
  });
  const filtering = !!statusFilter || !!search;
  const summaryFiltered = useQuery({
    queryKey: ["orders", activeSlug, "summary", statusFilter, search],
    queryFn: () => api.orderSummary(activeSlug, { status: statusFilter || undefined, q: search || undefined }),
    enabled: !!activeSlug && filtering,
  });
  const whole = summaryAll.data;
  const shown = filtering ? summaryFiltered.data : whole;
  // Purchases instances (named collections of the module). With no base-table
  // orders, present these as a chooser instead of a bare "nothing here" — the
  // aggregate dashboard tile lands here. Same pattern as Machines / Assets.
  const orderInstances = useQuery({
    queryKey: ["instances", activeSlug, "purchases"],
    queryFn: () => api.listInstances(activeSlug, "purchases"),
    enabled: !!activeSlug,
    staleTime: 30_000,
  });
  // Forward-a-receipt address (platform route, works even without Scan enabled),
  // shown here so Purchases is a place you can start a receipt from — not only Scan.
  const receiptAddrQ = useQuery({
    queryKey: ["receipt-address", activeSlug],
    queryFn: () => api.getReceiptAddress(activeSlug),
    enabled: !!activeSlug,
    staleTime: 5 * 60_000,
  });
  const receiptAddress = receiptAddrQ.data?.configured ? receiptAddrQ.data.address : null;
  // Scan-owned pending receipt sessions (imported, not yet confirmed into a PO).
  const modulesQ = useQuery({
    queryKey: ["modules", activeSlug],
    queryFn: () => api.orgModules(activeSlug),
    enabled: !!activeSlug,
    staleTime: 60_000,
  });
  const scanEnabled = (modulesQ.data?.items ?? []).some((m) => m.name === "core-scan" && m.enabled);
  const pendingReceiptsQ = useQuery({
    queryKey: ["pending-receipt-groups", activeSlug],
    queryFn: () => api.getPendingReceiptGroups(activeSlug),
    enabled: !!activeSlug && scanEnabled,
    staleTime: 30_000,
  });
  const pendingReceipts = pendingReceiptsQ.data?.groups ?? [];

  // The rows loaded so far, already filtered by the server.
  const filtered = orders.data?.pages.flatMap((p) => p.items) ?? [];
  const totalOrders = whole?.count ?? 0;
  const inTransit = whole?.in_transit ?? 0;
  const openOrders = whole?.open ?? 0;
  // Tell Ask Cobb what's on this screen (uses the order module's own statuses).
  usePublishChatContext({
    kind: "purchases:order",
    label: "Purchases",
    summary:
      `${totalOrders} order${totalOrders === 1 ? "" : "s"}` +
      (openOrders ? `, ${openOrders} open` : "") +
      (inTransit ? `, ${inTransit} in transit` : ""),
  });

  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "ordered_at", dir: "desc" });
  // A column sort orders what is loaded; "Load more" fetches the rest.
  const rows = sortOrders(filtered, sort);
  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "desc" }));
  // Header stats: over every order the filters match, from the server.
  const filteredSpend = shown?.spend ?? 0;
  const loadMoreBar = orders.hasNextPage && (
    <div className="flex items-center justify-center gap-3 border-t border-line dark:border-slate-700 px-3 py-2 text-xs text-muted">
      <span>
        Showing {filtered.length} of {shown?.count ?? "more"}
      </span>
      <button type="button" onClick={() => void orders.fetchNextPage()} disabled={orders.isFetchingNextPage} className="rounded border border-line dark:border-slate-600 px-3 py-1 font-medium text-content dark:text-mortar-100 hover:border-accent disabled:opacity-50">
        {orders.isFetchingNextPage ? "Loading…" : "Load more"}
      </button>
    </div>
  );
  const phone = usePhoneLayout();
  const receiptsCount = whole?.from_receipts ?? 0;

  const [newOpen, setNewOpen] = useState(false);
  const [vendorsOpen, setVendorsOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [selected, setSelected] = useTickedRows(orders.data ? filtered.map((o) => o.id) : null);

  // What is ticked IS context: with the panel open, "delete these" means the
  // ones on screen a person pointed at, and Cobb gets their ids rather than a
  // count he has to go and re-find.
  const askCobb = useAskCobbAboutSelection(selected, rows, "purchases:order", "order");
  const qcP = useQueryClient();
  const toastP = useToast();
  const confirmP = useConfirm();
  // Deleting an order (a record of money spent) is an owner's or admin's; the
  // server refuses a member, so a member is not offered it.
  const mayDeleteOrders = roleSatisfies(activeOrg?.role ?? null, ["owner", "admin"]);
  const bulkDelete = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) {
        await api.deleteOrder(activeSlug, id);
      }
    },
    onSuccess: () => {
      toastP.success(`Deleted ${selected.size} order${selected.size === 1 ? "" : "s"}`);
      setSelected(new Set());
      void qcP.invalidateQueries({ queryKey: ["orders", activeSlug] });
    },
    onError: (e) => toastP.error(errorSentence(e)),
  });
  function toggleRow(id: string, checked: boolean) {
    setSelected((s) => {
      const n = new Set(s);
      if (checked) n.add(id);
      else n.delete(id);
      return n;
    });
  }
  const allChecked = filtered.length > 0 && filtered.every((r) => selected.has(r.id));

  return (
    <div className="space-y-4">
      {/* The collection strip every collection uses (CollectionHeader): at a
          phone's width the name takes its own row and the controls wrap under
          it, so nothing runs off the edge and the status select shows all of
          its value. This page once kept one row that "yielded rather than
          wrapped", and at 390 px it ran past the width with the select
          reading "All stat" (#4390). */}
      <CollectionHeader
        title="Purchases"
        count={orders.isSuccess ? `${filtered.length} of ${shown?.count ?? filtered.length}` : undefined}
        filters={
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as Order["status"] | "")}
            aria-label="Status"
            className={`input !py-1 text-sm !w-auto ${HEADER_CONTROL}`}
          >
            <option value="">All statuses</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        }
        search={<SearchInput value={query} onChange={(v) => setQuery(v)} placeholder="vendor / order# / notes…" wrapperClassName="min-w-[10rem] flex-1 sm:w-64 sm:flex-none" />}
        actions={
          <>
            {/* Receipt intake sits with the other controls, not on a line of
                its own: the same chip the scan header carries. */}
            {receiptAddress && <ReceiptAddressChip address={receiptAddress} name={receiptAddrQ.data?.receipt_name ?? undefined} />}
            <button onClick={() => setVendorsOpen(true)} aria-label="Vendors" title="Vendors" className={headerButton()}>
              <Store size={14} /> <span className="hidden lg:inline">Vendors</span>
            </button>
            <button onClick={() => setImportOpen(true)} aria-label="Import orders" title="Import orders" className={headerButton()}>
              <Upload size={14} /> <span className="hidden lg:inline">Import</span>
            </button>
            <NewItemMenu kind="purchases:order">
              <button onClick={() => setNewOpen(true)} aria-label="New order" title="New order" className={headerButton("primary")}>
                <Plus size={14} /> <span className="hidden lg:inline">New order</span>
              </button>
            </NewItemMenu>
          </>
        }
      />

      {/* Receipts waiting, the figures, the spend chart and the orders each
          fill in from their own answer: drawn together, so none pushes the
          rows below it under a finger (#7796). */}
      <OnceQuiet className="space-y-4">
      {pendingReceipts.length > 0 && (
        <button
          type="button"
          onClick={() => navigate("/scan")}
          className="w-full flex items-center gap-3 rounded-xl border border-cobble-300/50 dark:border-cobble-700/50 bg-cobble-50/60 dark:bg-cobble-900/20 px-4 py-3 text-left hover:border-accent transition"
        >
          <Receipt size={18} className="text-accent shrink-0" />
          <span className="flex-1 min-w-0">
            <span className="block text-sm font-medium text-content dark:text-mortar-100">
              {pendingReceipts.length} receipt{pendingReceipts.length === 1 ? "" : "s"} with lines not yet filed
            </span>
            <span className="block text-xs text-muted dark:text-slate-400 truncate">
              {receiptGroupSummary(pendingReceipts)}  - the orders exist; their lines are waiting in the inbox
            </span>
          </span>
          <span className="text-xs font-medium text-accent whitespace-nowrap shrink-0">Review in scan inbox →</span>
        </button>
      )}

      {totalOrders > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <StatCard label="Orders" value={String(totalOrders)} hint={`${openOrders} open`} />
          <StatCard label="In transit" value={String(inTransit)} />
          <StatCard label="From receipts" value={String(receiptsCount)} />
          <StatCard
            label={`${statusFilter || query ? "Spend (filtered)" : "Total spend"}${shown && shown.priced < shown.count ? " so far" : ""}`}
            value={money(filteredSpend, shown?.currency) ?? money(0, shown?.currency)!}
            hint={`${shown?.count ?? 0} order${shown?.count === 1 ? "" : "s"}${shown && shown.priced < shown.count ? `, ${shown.count - shown.priced} unpriced` : ""}`}
          />
        </div>
      )}

      <MoneyTotalNotice total={shown?.money_total} />
      <UnconfirmedReceiptsBanner slug={activeSlug} />
      {whole && totalOrders > 0 && <PurchasesInsights summary={whole} />}

      {orders.isError && <QueryError what="your orders" onRetry={() => void orders.refetch()} />}
      {summaryAll.isSuccess && totalOrders === 0 && <ModulePurposeHint moduleName="purchases" />}

      {summaryAll.isSuccess && totalOrders === 0 && namedInstances(orderInstances.data?.items).length > 0 ? (
        <ModuleInstanceChooser instances={namedInstances(orderInstances.data?.items)} icon={Store} noun="order" />
      ) : (
      rows.length === 0 ? (
        // No rows: the sentence on its own, never centred across nine columns
        // a phone scrolls sideways to read half of.
        <div className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 px-4 py-10 text-center text-sm text-muted">
          {orders.isError ? "Couldn't load your orders." : totalOrders === 0 ? "No orders yet. Log the first with the + above." : "No matches with the current filters."}
        </div>
      ) : phone ? (
        <div className="space-y-2">
          <PhoneRecordList
            label="Orders"
            rows={rows.map((o) => ({
              id: o.id,
              name: o.vendor || o.order_number || "Order",
              state: o.stock_pending ? "Stock update pending" : o.status,
              identity: [o.vendor ? o.order_number : null],
              fields: [
                { label: "Ordered", value: fmtOrderDate(o.ordered_at) },
                { label: "Arrived", value: fmtOrderDate(o.arrived_at) },
                { label: "Items", value: o.item_count != null ? String(o.item_count) : null },
                { label: "Total", value: money(o.total, o.currency) },
              ],
            }))}
            onOpen={(id) => navigate(`/purchases/${id}`)}
            selection={{ selected, onToggle: toggleRow, onSelectAll: (checked) => setSelected(checked ? new Set(filtered.map((r) => r.id)) : new Set()) }}
          />
          {loadMoreBar}
        </div>
      ) : (
      <div className="rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-subtle/60 dark:bg-slate-800/40 text-[10px] uppercase tracking-widest text-muted dark:text-slate-400">
            <tr>
              <th className="w-8 px-3 py-2">
                <SelectBox checked={allChecked} onChange={(checked) => setSelected(checked ? new Set(filtered.map((r) => r.id)) : new Set())} label="Select all" />
              </th>
              <SortTh label="Vendor" sortKey="vendor" sort={sort} onSort={toggleSort} />
              <th className="text-left px-3 py-2">Order #</th>
              <SortTh label="Status" sortKey="status" sort={sort} onSort={toggleSort} />
              <SortTh label="Ordered" sortKey="ordered_at" sort={sort} onSort={toggleSort} />
              <SortTh label="Arrived" sortKey="arrived_at" sort={sort} onSort={toggleSort} />
              <SortTh label="Items" sortKey="items" sort={sort} onSort={toggleSort} align="right" />
              <SortTh label="Total" sortKey="total" sort={sort} onSort={toggleSort} align="right" />
              <th className="w-6"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line dark:divide-slate-700">
            {rows.map((o) => (
              <tr
                key={o.id}
                onClick={() => navigate(`/purchases/${o.id}`)}
                className="hover:bg-subtle dark:hover:bg-slate-800/40 transition cursor-pointer"
              >
                <td
                  className="px-3 py-2 w-8"
                  onClick={(e) => e.stopPropagation()}
                >
                  <SelectBox checked={selected.has(o.id)} onChange={(checked) => toggleRow(o.id, checked)} label={`Select ${o.vendor || o.order_number}`} />
                </td>
                <td className="px-3 py-2 max-w-[220px]">
                  <VendorChip name={o.vendor} />
                </td>
                <td className="px-3 py-2 text-muted dark:text-slate-400 font-mono text-xs">
                  <span className="inline-flex items-center gap-1.5">
                    {o.order_number || "—"}
                    {orderHasReceipt(o) && (
                      <Receipt size={12} className="text-accent shrink-0" aria-label="Imported from a receipt" />
                    )}
                  </span>
                </td>
                <td className="px-3 py-2">
                  <StatusPill status={o.status} stockPending={o.stock_pending} />
                </td>
                <td className="px-3 py-2 text-muted dark:text-slate-400 text-xs whitespace-nowrap">
                  {fmtOrderDate(o.ordered_at) ?? "—"}
                </td>
                <td className="px-3 py-2 text-muted dark:text-slate-400 text-xs whitespace-nowrap">
                  {fmtOrderDate(o.arrived_at) ?? "—"}
                </td>
                <td className="px-3 py-2 text-right text-muted dark:text-slate-400 font-mono text-xs">
                  {o.item_count ?? "—"}
                </td>
                <td className="px-3 py-2 text-right font-mono text-xs text-content dark:text-mortar-200">
                  {money(o.total, o.currency) ?? "—"}
                </td>
                <td className="px-2 py-2 text-faint dark:text-slate-600">
                  <ChevronRight size={14} />
                </td>
              </tr>
            ))}
          </tbody>
          {rows.length > 0 && (
            <tfoot className="border-t-2 border-line dark:border-slate-700">
              <tr className="text-xs font-mono">
                <td colSpan={6} />
                <td className="px-3 py-2 text-right text-[10px] uppercase tracking-widest text-faint">{shown && shown.priced < shown.count ? `Total so far, ${shown.count - shown.priced} unpriced` : "Total"}</td>
                <td className="px-3 py-2 text-right font-semibold text-content dark:text-mortar-100">
                  {money(filteredSpend)}
                </td>
                <td />
              </tr>
            </tfoot>
          )}
        </table>
        {loadMoreBar}
      </div>
      )
      )}

      <OrderDetailModal orderId={id ?? null} onClose={closeOrder} />
      <NewOrderModal open={newOpen} onClose={() => setNewOpen(false)} />
      <ImportOrdersModal open={importOpen} onClose={() => setImportOpen(false)} />
      {/* A vendor's own address (/purchases/vendors/<id>, what search and a
          link hand out) opens the vendors panel on that vendor. */}
      {(vendorsOpen || vendorId) && (
        <VendorsModal
          initialVendorId={vendorId}
          onClose={() => {
            setVendorsOpen(false);
            if (vendorId) navigate("/purchases");
          }}
        />
      )}
      <BulkActionBar
        records={{ kind: "purchases:order", ids: Array.from(selected) }}
        onAskCobb={askCobb}
        count={selected.size}
        onClear={() => setSelected(new Set())}
        actions={
          <>
            <BulkSetField records={Array.from(selected).map((id) => ({ kind: "purchases:order", id }))} onDone={() => setSelected(new Set())} />
            {mayDeleteOrders && <button
            type="button"
            disabled={bulkDelete.isPending}
            onClick={async () => {
              const ok = await confirmP({
                title: `Delete ${selected.size} order${selected.size === 1 ? "" : "s"}?`,
                message: "This removes the rows from the workspace permanently.",
                confirmLabel: "Delete",
                destructive: true,
              });
              if (ok) bulkDelete.mutate(Array.from(selected));
            }}
            className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded text-ember-600 dark:text-ember-400 hover:text-ember-700 disabled:opacity-50"
          >
            <Trash2 size={12} /> Delete
          </button>}
          </>
        }
      />
      </OnceQuiet>
    </div>
  );
}

function StatusPill({ status, stockPending }: { status: Order["status"]; stockPending?: boolean }) {
  const palette: Record<Order["status"], string> = {
    planned: "bg-subtle text-content dark:bg-slate-800 dark:text-slate-300",
    ordered: "bg-cobble-100 text-accent dark:bg-cobble-700/40 dark:text-cobble-200",
    "in-transit": "bg-moss-100 text-moss-700 dark:bg-moss-700/40 dark:text-moss-200",
    arrived: "bg-moss-200 text-moss-800 dark:bg-moss-700 dark:text-moss-100",
    cancelled: "bg-ember-100 text-ember-700 dark:bg-ember-700/40 dark:text-ember-200",
  };
  return (
    <span className={"inline-block px-1.5 py-0.5 rounded uppercase tracking-widest text-[9px] " + palette[status]}>
      {stockPending ? "Stock update pending" : status}
    </span>
  );
}

// A clean, paper-styled render of a receipt built from the order's own parsed
// data (vendor, order #, date, line items, totals) — far nicer than dumping the
// raw email body / text source. Stays truthful: any gap between the line-item
// subtotal + shipping and the recorded total shows as a "Tax / other" line so
// the figures always reconcile, and "View original" keeps the raw source one tap
// away for full fidelity (reported 2026-07-26).
function ReceiptRenderModal({
  order,
  onViewOriginal,
  onClose,
}: {
  order: Order & { items: OrderItem[] };
  onViewOriginal: (() => void) | null;
  onClose: () => void;
}) {
  const money = (v: string | number | null | undefined, currency = order.currency) => formatStoredMoney(v, "amount", { currency });
  const items = order.items ?? [];
  const subtotal = items.reduce((s, it) => s + (lineAmount(it) ?? 0), 0);
  const shipping = order.shipping_cost != null ? Number(order.shipping_cost) : 0;
  const shippingCurrency = order.shipping_currency ?? fieldCurrency(order.metadata, "shipping_cost", order.currency);
  const linesSubtotal = order.computed_subtotal ?? (order.computed_total != null ? order.computed_total - (order.shipping_total ?? shipping) : subtotal);
  const computed = order.computed_total ?? linesSubtotal + (order.shipping_total ?? shipping);
  const total = order.total_cost != null ? Number(order.total_cost) : computed;
  const other = total - computed;
  const pricedLines = { lines: items.length, unpriced: items.filter((it) => lineAmount(it) == null).length };
  const host = order.url ? order.url.replace(/^https?:\/\//, "").replace(/\/.*$/, "") : null;
  const meta = [host, order.order_number ? `Order #${order.order_number}` : null, fmtOrderDate(order.ordered_at)]
    .filter(Boolean)
    .join("  ·  ");
  return (
    <Modal open onClose={onClose} title="Receipt" size="content">
      <div className="mx-auto w-full max-w-sm rounded-lg bg-[#efe9dc] text-[#33302a] p-6 font-mono shadow-inner">
        <div className="text-lg font-bold tracking-wide">{(order.vendor || "Receipt").toUpperCase()}</div>
        {meta && <div className="text-[11px] text-[#7a7263] mb-4">{meta}</div>}
        {items.length === 0 ? (
          <div className="text-xs text-[#7a7263] italic py-2">No itemised lines were parsed from this receipt.</div>
        ) : (
          <div>
            {items.map((it) => {
              const qty = Number(it.qty);
              const ext = lineAmount(it);
              return (
                <div key={it.id} className="flex justify-between gap-3 text-sm border-b border-dotted border-[#bcb4a2] py-1.5">
                  <span className="min-w-0 break-words">
                    {it.description ?? "—"}
                    {qty > 1 ? `  ×${qty}` : ""}
                  </span>
                  <span className="shrink-0 tabular-nums">{ext != null ? money(ext, it.currency) : ""}</span>
                </div>
              );
            })}
          </div>
        )}
        <div className="mt-3 space-y-1 text-xs">
          <div className="flex justify-between">
            <span>{linesTotalLabel(pricedLines, "Subtotal")}</span>
            <span className="tabular-nums">{money(linesSubtotal)}</span>
          </div>
          {shipping > 0 && (
            <div className="flex justify-between">
              <span>Shipping</span>
              <span className="tabular-nums">{money(shipping, shippingCurrency)}</span>
            </div>
          )}
          {Math.abs(other) >= 0.01 && (
            <div className="flex justify-between">
              <span>Tax / other</span>
              <span className="tabular-nums">{money(other)}</span>
            </div>
          )}
          <div className="flex justify-between font-bold text-sm border-t border-[#bcb4a2] pt-1.5 mt-1.5">
            <span>{order.total_cost != null ? "TOTAL" : linesTotalLabel(pricedLines, "TOTAL")}</span>
            <span className="tabular-nums">{money(total)}</span>
          </div>
        </div>
        {onViewOriginal && (
          <button
            onClick={onViewOriginal}
            className="mt-5 text-[11px] text-[#7a7263] hover:text-[#33302a] underline underline-offset-2"
          >
            View original email / photo
          </button>
        )}
      </div>
    </Modal>
  );
}

function OrderDetailModal({ orderId, onClose }: { orderId: string | null; onClose: () => void }) {
  const money = (v: string | number | null | undefined, currency = order.data?.currency) => formatStoredMoney(v, "amount", { currency });
  const { activeSlug, activeOrg } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const order = useQuery({
    queryKey: ["order", activeSlug, orderId],
    queryFn: () => api.getOrder(activeSlug, orderId!),
    enabled: !!orderId,
  });
  const edits = useRecordEdits(order.data);
  const update = useMutation({
    // Judged against the record as this page shows it: a newer save from
    // another tab stands, or this one is refused and says so (#7925).
    mutationFn: (patch: Partial<Order>) => edits(patch, (e) => api.updateOrder(activeSlug, orderId!, e)),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["order", activeSlug, orderId] });
      void qc.invalidateQueries({ queryKey: ["orders", activeSlug] });
    },
    onError: (e: unknown) => toast.error(`Couldn't save that change: ${errorSentence(e)}`),
  });
  // Native-field presentation (relabel + show/hide via bundle/config); no-op
  // until an override exists. Same pattern as AssetsPage.
  const fp = useFieldPresentation("purchases:order");
  const routeFor = useDetailRoute(activeSlug);
  const remove = useMutation({
    mutationFn: () => api.deleteOrder(activeSlug, orderId!),
    onSuccess: () => {
      toast.success("Order deleted.");
      void qc.invalidateQueries({ queryKey: ["orders", activeSlug] });
      onClose();
    },
    onError: (e: unknown) => toast.error(errorSentence(e, "Couldn't delete.")),
  });
  const [receiptView, setReceiptView] = useState<"none" | "render" | "original">("none");
  // The line a return is being started for ("" = the form, no line chosen).
  const [returnLine, setReturnLine] = useState<string | null>(null);
  const [addingTracking, setAddingTracking] = useState(false);

  const o = order.data;
  const items: OrderItem[] = o?.items ?? [];
  const receiptFileId = typeof o?.metadata?.receipt_file_id === "string" ? (o.metadata.receipt_file_id as string) : null;
  // Reconcile the line items against the order total so a mis-parsed receipt is
  // obvious: Σ(qty × unit) + shipping vs the recorded total.
  const subtotal = items.reduce((s, it) => s + (lineAmount(it) ?? 0), 0);
  const shipping = o?.shipping_cost != null ? Number(o.shipping_cost) : 0;
  const shippingCurrency = o?.shipping_currency ?? fieldCurrency(o?.metadata, "shipping_cost", o?.currency);
  const linesSubtotal = o?.computed_subtotal ?? (o?.computed_total != null ? o.computed_total - (o.shipping_total ?? shipping) : subtotal);
  const computed = o?.computed_total ?? linesSubtotal + (o?.shipping_total ?? shipping);
  const totalNum = o?.total_cost != null ? Number(o.total_cost) : null;
  const reconciles = totalNum != null && Math.abs(totalNum - computed) < 0.01;
  const pricedLines = { lines: items.length, unpriced: items.filter((it) => lineAmount(it) == null).length };

  async function handleDelete() {
    if (!o) return;
    const ok = await confirm({
      title: `Delete order from ${o.vendor || "(unknown vendor)"}?`,
      message: `This deletes the order and all ${o.items?.length ?? 0} line item${o.items?.length === 1 ? "" : "s"}. Stock that was already received is NOT rolled back.`,
      confirmLabel: "Delete order",
      destructive: true,
    });
    if (ok) remove.mutate();
  }

  return (
    <>
    {receiptView === "render" && o && (
      <ReceiptRenderModal
        order={o}
        onViewOriginal={receiptFileId ? () => setReceiptView("original") : null}
        onClose={() => setReceiptView("none")}
      />
    )}
    {receiptView === "original" && receiptFileId && (
      <ReceiptSourceViewer slug={activeSlug} fileId={receiptFileId} onClose={() => setReceiptView("none")} />
    )}
    <RecordFormModal
      open={!!orderId}
      onClose={onClose}
      title={
        o ? (
          <span className="inline-flex items-baseline gap-1.5">
            <span className="font-bold">{o.vendor || "Order"}</span>
            {o.order_number && (
              <span className="font-mono text-[0.8em] font-medium text-muted dark:text-slate-400">#{o.order_number}</span>
            )}
          </span>
        ) : (
          "loading…"
        )
      }
      subtitle={
        o ? (
          <span className="inline-flex items-center gap-2 flex-wrap">
            {fmtOrderDate(o.ordered_at) && <span>{fmtOrderDate(o.ordered_at)}</span>}
            <StatusPill status={o.status} stockPending={o.stock_pending} />
            {money(o.total, o.currency) && (
              <span className="font-mono text-content dark:text-mortar-100 font-semibold">
                {money(o.total, o.currency)}
                <span className="text-faint font-normal"> · {items.length} item{items.length === 1 ? "" : "s"}</span>
              </span>
            )}
          </span>
        ) : undefined
      }
    >
      {o ? (
        <div className="space-y-4">
          <EntityActionsBar entityKind="purchases:order" entityId={o.id} entityLabel={o.order_number ? `${o.vendor || "Order"} #${o.order_number}` : o.vendor || "Order"} />
          {o.stock_pending && <p role="status" className="text-sm text-muted">Delivery recorded. Stock updates are pending and will be retried automatically.</p>}
          {receiptFileId && (
            <button
              type="button"
              onClick={() => setReceiptView(items.length > 0 ? "render" : "original")}
              className="w-full flex items-center gap-3 rounded-xl border border-line dark:border-slate-700 bg-subtle dark:bg-slate-800/40 px-3.5 py-2.5 text-left hover:border-accent transition"
            >
              <span className="grid place-items-center w-9 h-9 rounded-lg bg-surface dark:bg-slate-900 border border-line dark:border-slate-700 shrink-0">
                <Receipt size={16} className="text-accent" />
              </span>
              <span className="flex-1 min-w-0">
                <span className="block text-sm font-medium text-content dark:text-mortar-100">Receipt{o.vendor ? ` · ${o.vendor}` : ""}</span>
                <span className="block text-xs text-faint">
                  {[fmtOrderDate(o.ordered_at), o.order_number ? `#${o.order_number}` : null, `${items.length} line${items.length === 1 ? "" : "s"}`]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              <span className="text-xs font-medium text-accent whitespace-nowrap">View receipt →</span>
            </button>
          )}
          <FieldPack
            className="text-xs"
            items={[
              !fp.hidden("vendor")
                ? {
                    need: fieldNeed("vendor", { control: "picker", label: fp.label("vendor", "Vendor") }),
                    node: (
                      <LabeledField as="div" label={fp.label("vendor", "Vendor")}>
                        <VendorPicker slug={activeSlug} orderId={o.id} vendorId={o.vendor_id} vendorName={o.vendor ?? ""} onChange={(id, name) => update.mutate({ vendor_id: id, vendor: name || null })} />
                      </LabeledField>
                    ),
                  }
                : null,
              !fp.hidden("order_number") ? editFieldItem("order_number", { label: fp.label("order_number", "Order #"), value: o.order_number ?? "", onCommit: (v) => update.mutate({ order_number: v || null }) }) : null,
              !fp.hidden("status")
                ? {
                    need: fieldNeed("status", { control: "choice", label: fp.label("status", "Status"), choices: STATUSES }),
                    node: <EditSelect label={fp.label("status", "Status")} value={o.status} options={STATUSES} onCommit={(v) => update.mutate({ status: v as Order["status"] })} />,
                  }
                : null,
              !fp.hidden("tracking_number") ? editFieldItem("tracking_number", { label: fp.label("tracking_number", "Tracking #"), value: o.tracking_number ?? "", onCommit: (v) => update.mutate({ tracking_number: v || null }) }) : null,
              !fp.hidden("ordered_at") ? editFieldItem("ordered_at", { label: fp.label("ordered_at", "Ordered at"), value: o.ordered_at ?? "", type: "date", onCommit: (v) => update.mutate({ ordered_at: v || null }) }) : null,
              !fp.hidden("expected_arrival") ? editFieldItem("expected_arrival", { label: fp.label("expected_arrival", "Expected arrival"), value: o.expected_arrival ?? "", type: "date", onCommit: (v) => update.mutate({ expected_arrival: v || null }) }) : null,
              !fp.hidden("arrived_at") ? editFieldItem("arrived_at", { label: fp.label("arrived_at", "Arrived at"), value: o.arrived_at ?? "", type: "date", onCommit: (v) => update.mutate({ arrived_at: v || null }) }) : null,
              !fp.hidden("url") ? editFieldItem("url", { label: fp.label("url", "URL"), value: o.url ?? "", type: "url", onCommit: (v) => update.mutate({ url: v || null }) }) : null,
              !fp.hidden("total_cost") ? moneyFieldItem("total_cost", { label: fp.label("total_cost", "Total cost"), value: o.total_cost, storage: "amount", currency: o.currency, onCurrencyChange: (currency) => update.mutate({ metadata: { currency } }), onCommit: (v) => update.mutate({ total_cost: v == null ? null : String(v), metadata: { currency: o.currency } }) }) : null,
              !fp.hidden("shipping_cost") ? moneyFieldItem("shipping_cost", { label: fp.label("shipping_cost", "Shipping cost"), value: o.shipping_cost, storage: "amount", currency: o.currency, onCurrencyChange: (currency) => update.mutate({ metadata: { currency } }), onCommit: (v) => update.mutate({ shipping_cost: v == null ? null : String(v), metadata: { currency: o.currency } }) }) : null,
              editFieldItem("notes", { label: "Notes", value: o.notes ?? "", multiline: true, maxLength: RECORD_NOTES_MAX, onCommit: (v) => update.mutate({ notes: v || null }) }),
            ]}
          />
          {/* No total stated: the order's lines are what it cost, and that is
              the figure spend counts. Saying so beside the empty field. */}
          {o.total_cost == null && o.total != null && (
            <p className="text-xs text-muted" data-testid="total-from-lines">
              No total entered, so it counts as {money(o.total, o.currency)}: its lines{shipping > 0 ? " plus shipping" : ""}{Number(o.refunded ?? 0) > 0 ? ", less refunds" : ""}.
            </p>
          )}

          {/* Before it arrives the choice is still open; after, the lines have
              been received one way or the other, and only a line added later
              reads it. */}
          {o.status !== "arrived" ? (
            <AddToStockChoice checked={o.add_to_stock !== false} onChange={(v) => update.mutate({ add_to_stock: v })} disabled={update.isPending} />
          ) : o.add_to_stock === false ? (
            <p className="text-xs text-muted" data-testid="logged-past-purchase">
              Logged as a past purchase: its lines did not add to stock.
            </p>
          ) : null}

          <OrderPageStatus page={o.order_page} />

          {/* The order's own fields: whatever a bundle or a person adds to a
              purchase order on /fields, editable here. */}
          <CustomFieldsPanel
            entityKind="purchases:order"
            entityId={o.id}
            values={o.metadata ?? {}}
            onCommit={(name, value) => update.mutate({ metadata: { [name]: value } })}
          />

          {/* Contributed detail panels (e.g. core-shipments' Shipment) — the
              panel registry renders whatever enabled modules declare for
              purchases:order; this page names no contributor. The tracking
              number rides along as a hint because it is the order's, not the
              contributor's, to read. */}
          <ContributedDetailPanels
            target="purchases:order"
            ctx={{
              slug: activeSlug,
              entityId: o.id,
              entityTitle: o.vendor ?? o.order_number ?? "Order",
              hints: { tracking_number: o.tracking_number ?? undefined },
            }}
          />

          <div>
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="text-[10px] uppercase tracking-widest text-accent">
                line items ({items.length})
              </div>
              {o.status !== "arrived" && o.status !== "cancelled" && items.some((i) => !i.received_at) && !addingTracking && (
                <button type="button" onClick={() => setAddingTracking(true)} className="text-xs text-accent hover:underline">
                  + Add tracking
                </button>
              )}
            </div>
            {addingTracking && <AddTrackingSheet slug={activeSlug} order={o} items={items} onClose={() => setAddingTracking(false)} />}
            <div className="mb-2"><ScanToReceive key={o.id} slug={activeSlug} order={o} items={items} /></div>
            <div className="mb-2"><PrintFormButton formId="purchases:order" recordId={o.id} label="Print purchase order" /></div>
            {items.length === 0 ? (
              <div className="text-xs text-faint italic">No items on this order.</div>
            ) : (
              <>
                <ul className="space-y-1.5">
                  {items.map((it) => (
                    <OrderLineItem key={it.id} slug={activeSlug} order={o} item={it} routeFor={routeFor} totalColumn={items.some((i) => lineAmount(i) != null)} controls={<OrderLineControls slug={activeSlug} order={o} item={it} onStartReturn={() => setReturnLine(it.id)} />} />
                  ))}
                </ul>
                <div className="mt-3 pt-2.5 border-t border-dashed border-line dark:border-slate-700 space-y-1 text-sm">
                  <div className="flex justify-between text-muted">
                    <span data-testid="order-subtotal">{pricedLines.unpriced ? linesTotalLabel(pricedLines, "Subtotal") : `Subtotal (${items.length} line${items.length === 1 ? "" : "s"})`}</span>
                    <span className="font-mono">{money(linesSubtotal)}</span>
                  </div>
                  {shipping > 0 && (
                    <div className="flex justify-between text-muted">
                      <span>Shipping</span>
                      <span className="font-mono">{money(shipping, shippingCurrency)}</span>
                    </div>
                  )}
                  {totalNum != null && (
                    <div className="flex justify-between font-semibold text-content dark:text-mortar-100">
                      <span className="inline-flex items-center gap-2">
                        Total
                        {reconciles ? (
                          <span className="text-[10px] font-mono text-moss-600 dark:text-moss-400">✓ matches</span>
                        ) : (
                          <span className="text-[10px] font-mono text-ember-500" title={`Line items + shipping = ${money(computed)}`}>
                            ⚠ off by {money(Math.abs(totalNum - computed))}
                          </span>
                        )}
                      </span>
                      <span className="font-mono">{money(totalNum)}</span>
                    </div>
                  )}
                  {Number(o.refunded ?? 0) > 0 && (
                    <div className="flex justify-between text-muted" data-testid="order-refunded">
                      <span>Refunded</span>
                      <span className="font-mono">−{money(o.refunded)}</span>
                    </div>
                  )}
                </div>
              </>
            )}
            <AddOrderLine key={o.id} slug={activeSlug} order={o} />
          </div>

          <OrderReturns key={`returns-${o.id}`} slug={activeSlug} order={o} items={items} startLine={returnLine} onStartLine={setReturnLine} />

          <div className="pt-3 border-t border-line dark:border-slate-700 flex items-center justify-between">
            {roleSatisfies(activeOrg?.role ?? null, ["owner", "admin"]) ? (
              <button
                onClick={handleDelete}
                className="text-[10px] uppercase tracking-widest text-faint hover:text-ember-500 transition flex items-center gap-1"
              >
                <Trash2 size={11} /> delete order
              </button>
            ) : (
              <span />
            )}
            <button
              onClick={onClose}
              className="px-3 py-1.5 rounded-md text-sm font-medium text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800 transition"
            >
              Close
            </button>
          </div>
        </div>
      ) : (
        <div className="text-xs text-faint">loading…</div>
      )}
      <MoneyTotalNotice total={o?.money_total} />
    </RecordFormModal>
    </>
  );
}

// One order line item: resolves its part (inventory:part) to a live thumbnail +
// name that links to the item's page. If the part was deleted (lookup 404s) the
// line stays visible but is struck through + flagged, never a silent dead row.
function OrderLineItem({
  slug,
  item,
  order,
  routeFor,
  controls,
  totalColumn,
}: {
  slug: string;
  order: Order;
  item: OrderItem;
  routeFor: (kind: string, id: string) => string | null;
  controls?: ReactNode;
  /** A line's total has a column of its own only when some line of the
   *  order has a price; with none, the column would only hold blanks. */
  totalColumn: boolean;
}) {
  const money = (v: string | number | null | undefined, currency = item.currency) => formatStoredMoney(v, "amount", { currency });
  const resolved = useQuery({
    queryKey: ["entity", slug, "inventory:part", item.part_id],
    queryFn: () => api.lookupEntity(slug, "inventory:part", item.part_id!),
    enabled: !!item.part_id,
    retry: false,
    staleTime: 60_000,
  });
  const ent = resolved.data;
  const partDeleted = !!item.part_id && resolved.isError;
  const name = ent?.title ?? item.description ?? "—";
  const href = ent?.detailUrl ?? (item.part_id ? routeFor("inventory:part", item.part_id) : null);
  const qty = Number(item.qty);
  const unit = item.unit_cost != null ? Number(item.unit_cost) : null;
  const { each, total: ext } = lineFigures(qty, unit, (v) => formatUnitPrice(v, { currency: item.currency }), item.line_amount == null ? null : Number(item.line_amount));
  const actions = usePurchaseLineActions(slug, order, item);

  const inner = (
    <>
      <EntityThumb
        src={partDeleted ? null : (ent?.image_path ?? null)}
        alt={name}
        size={36}
        className="rounded-lg ring-1 ring-line dark:ring-slate-700 shrink-0"
      />
      <span className="flex-1 min-w-0" data-testid="order-line-name">
        <span className={partDeleted ? "text-faint line-through text-sm" : "text-content dark:text-mortar-100 text-sm"}>{name}</span>
        {partDeleted && (
          <span className="ml-2 text-[9px] uppercase tracking-wider text-ember-500 border border-ember-500/40 bg-ember-500/10 rounded px-1.5 py-0.5">
            part deleted
          </span>
        )}
        {item.received_qty != null && Number(item.received_qty) > 0 && (
          <span className="block text-xs text-muted" data-testid="order-line-received">
            {lineReceivedSentence(Number(item.received_qty), qty)}
          </span>
        )}
        {/* On a phone the count and price read under the name, so the name
            has the row's width; a line with no price shows no total (#6147). */}
        <span className="block sm:hidden font-mono text-xs text-muted" data-testid="order-line-price">
          {each}
          {ext != null ? ` · ${money(ext)}` : ""}
        </span>
      </span>
      <span className="hidden sm:inline font-mono text-xs text-muted whitespace-nowrap">{each}</span>
      {totalColumn && (
        <span className="hidden sm:block font-mono text-xs text-content dark:text-mortar-100 w-16 text-right shrink-0">
          {ext != null ? money(ext) : ""}
        </span>
      )}
    </>
  );

  const cls =
    "flex items-center gap-3 px-2.5 py-2 rounded-lg border border-line dark:border-slate-700 transition";
  return (
    <li style={{ listStyle: "none" }} className="flex flex-wrap items-center gap-1">
      {href && !partDeleted ? (
        <Link to={href} className={`${cls} flex-1 min-w-0 hover:border-accent hover:bg-subtle dark:hover:bg-slate-800/50`}>
          {inner}
        </Link>
      ) : (
        <div className={`${cls} flex-1 min-w-0`}>{inner}</div>
      )}
      {/* On a phone Scan the items takes a line under the row, never the
          name's width beside it (#6147). It is offered only when the line
          has units to scan in, and says why not when the person can change
          that (#6219). */}
      {actions.scanIn.offered ? (
        <span className="order-last basis-full pl-12 sm:order-none sm:basis-auto sm:pl-0">
          <OrderLineScanIn itemId={item.id} />
        </span>
      ) : actions.scanIn.reason ? (
        <span data-testid="order-line-scan-in-why" className="order-last basis-full pl-12 text-xs text-muted dark:text-slate-400">
          {actions.scanIn.reason}
        </span>
      ) : null}
      {controls}
    </li>
  );
}

function NewOrderModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const mainCurrency = useMoneyCurrency();
  const [currency, setCurrency] = useState(mainCurrency);
  const { activeSlug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [vendorId, setVendorId] = useState<string | null>(null);
  const [vendorName, setVendorName] = useState<string>("");
  const [orderNumber, setOrderNumber] = useState("");
  const [status, setStatus] = useState<Order["status"]>("ordered");
  // Logging a purchase that already arrived: its lines add their stock unless
  // this is history being filled in, whose stock was counted long ago.
  const [addToStock, setAddToStock] = useState(true);
  useEffect(() => {
    if (open) {
      setCurrency(mainCurrency);
      setVendorId(null);
      setVendorName("");
      setOrderNumber("");
      setStatus("ordered");
      setAddToStock(true);
    }
  }, [open, mainCurrency]);
  // After the reset above, so what was typed before a reload or a stray close
  // comes back over it, per workspace and person, until the order is made (#4115).
  const draft = useCreateDraft({
    form: "purchases:new-order",
    slug: activeSlug,
    token: getToken(),
    open,
    values: { vendorName, orderNumber, status, currency },
    empty: { vendorName: "", orderNumber: "", status: "ordered", currency: mainCurrency },
    restore: (v) => {
      setVendorName(String(v.vendorName ?? ""));
      setOrderNumber(String(v.orderNumber ?? ""));
      setStatus((v.status as Order["status"]) || "ordered");
      setCurrency(String(v.currency || mainCurrency));
    },
  });

  const create = useMutation({
    mutationFn: () =>
      api.createOrder(activeSlug, {
        vendor_id: vendorId,
        vendor: vendorName.trim() || null,
        order_number: orderNumber.trim() || null,
        status,
        add_to_stock: status === "arrived" ? addToStock : true,
        metadata: { currency },
      }),
    onSuccess: (o) => {
      draft.clear();
      toast.success("Order created.");
      void qc.invalidateQueries({ queryKey: ["orders", activeSlug] });
      onClose();
      navigate(`/purchases/${o.id}`);
    },
    onError: (e: unknown) => toast.error(errorSentence(e, "Couldn't create.")),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    create.mutate();
  }

  return (
    <RecordFormModal open={open} onClose={onClose} title="New order">
      <form onSubmit={submit} className="space-y-3">
        <CreateDraftNote draft={draft} />
        <FieldPack items={[
          {
            need: fieldNeed("vendor", { control: "picker", label: "Vendor" }),
            node: (
              <label className="block">
                <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Vendor</span>
                <VendorPicker
                  slug={activeSlug}
                  vendorId={vendorId}
                  vendorName={vendorName}
                  onChange={(id, name) => { setVendorId(id); setVendorName(name); }}
                />
              </label>
            ),
          },
          {
            need: fieldNeed("order_number", { control: "text", label: "Order #" }),
            node: (
              <label className="block">
                <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Order #</span>
                <input value={orderNumber} onChange={(e) => setOrderNumber(e.target.value)} className="input" />
              </label>
            ),
          },
          {
            need: fieldNeed("status", { control: "choice", label: "Status" }),
            node: (
              <label className="block">
                <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Status</span>
                <select value={status} onChange={(e) => setStatus(e.target.value as Order["status"])} className="input">
                  {STATUSES.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </label>
            ),
          },
          {
            need: fieldNeed("currency", { control: "picker", label: "Order currency" }),
            node: (
              <CurrencyPicker value={currency} onChange={setCurrency} label="Order currency" />
            ),
          },
        ]} />
        {status === "arrived" && <AddToStockChoice checked={addToStock} onChange={setAddToStock} />}
        <div className="flex items-center justify-end gap-2 pt-2 border-t border-line dark:border-slate-700">
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-md text-sm font-medium text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800 transition">
            Cancel
          </button>
          <button type="submit" disabled={create.isPending} className="px-3 py-1.5 rounded-md text-sm font-medium bg-slate-700 hover:bg-slate-600 text-mortar-50 transition disabled:opacity-50">
            {create.isPending ? "Creating…" : "Create"}
          </button>
        </div>
      </form>
    </RecordFormModal>
  );
}



// The order's vendor, through the one choice picker: the workspace's vendors,
// the ones ordered from most first. Typing a name that is not one of them adds
// it as a vendor and links the order (with an Undo that takes the vendor back
// off), so a shop typed once is offered on the next order (#4516). Reports both
// the id (for linking) and the name (dual-written to the order's legacy
// `vendor` text).
function VendorPicker({
  slug,
  orderId,
  vendorId,
  vendorName,
  onChange,
}: {
  slug: string;
  /** The saved order whose field this is: a vendor made here is its, and its Undo takes it off again. */
  orderId?: string;
  vendorId: string | null;
  vendorName: string;
  onChange: (vendorId: string | null, vendorName: string) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const runIssuedUndo = useRunIssuedUndo();
  const vendors = useQuery({ queryKey: ["vendors", slug], queryFn: () => api.listVendors(slug), enabled: !!slug });
  const options = (vendors.data?.items ?? []).map((v) => ({ value: v.name, uses: v.order_count }));
  const byName = (name: string) => (vendors.data?.items ?? []).find((v) => v.name.trim().toLowerCase() === name.trim().toLowerCase());

  const commit = async (name: string | null) => {
    if (!name) return onChange(null, "");
    const known = byName(name);
    if (known) return onChange(known.id, known.name);
    try {
      const v = await api.createVendor(slug, { name }, orderId ? { forOrder: orderId } : {});
      void qc.invalidateQueries({ queryKey: ["vendors", slug] });
      onChange(v.id, v.name);
      if (!undoStepsOf(v.undo).length) return void toast.success(`"${v.name}" is now a vendor`);
      toast.action(`"${v.name}" is now a vendor`, {
        actionLabel: "Undo",
        onAction: async () => {
          // The Undo the server issued: it is refused while an order names the vendor (#9383).
          const said = await runIssuedUndo(v.undo);
          if (said) return void toast.error(said);
          void qc.invalidateQueries({ queryKey: ["vendors", slug] });
          onChange(null, v.name);
        },
      });
    } catch (e) {
      // Kept as the order's own vendor text; only making it a vendor failed.
      onChange(null, name);
      toast.error(errorSentence(e, "Couldn't add the vendor."));
    }
  };

  return (
    <ChoiceCombobox
      label="Vendor"
      value={(vendorId ? vendors.data?.items.find((v) => v.id === vendorId)?.name : null) ?? (vendorName || null)}
      options={options}
      onCommit={(v) => void commit(v)}
    />
  );
}

// Vendor management surface: list with order-count + spend rollup, add, edit,
// delete. Opened from the Purchases header.
function VendorsModal({ onClose, initialVendorId }: { onClose: () => void; initialVendorId?: string }) {
  const { activeSlug, activeOrg } = useActiveOrg();
  const mayDelete = roleSatisfies(activeOrg?.role ?? null, ["owner", "admin"]);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const vendors = useQuery({ queryKey: ["vendors", activeSlug], queryFn: () => api.listVendors(activeSlug), enabled: !!activeSlug });
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [viewing, setViewing] = useState<string | null>(initialVendorId ?? null);
  const openOrder = (orderId: string) => {
    onClose();
    navigate(`/purchases/${orderId}`);
  };

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["vendors", activeSlug] });
    void qc.invalidateQueries({ queryKey: ["orders", activeSlug] });
  };
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteVendor(activeSlug, id),
    onSuccess: () => { toast.success("Vendor deleted."); invalidate(); },
    onError: (e: unknown) => toast.error(errorSentence(e, "Couldn't delete.")),
  });

  if (viewing) {
    return (
      <RecordFormModal open onClose={onClose} title="Vendor">
        <VendorDetailPane
          slug={activeSlug}
          vendorId={viewing}
          onBack={() => setViewing(null)}
          onOpenOrder={openOrder}
          onChanged={invalidate}
        />
      </RecordFormModal>
    );
  }

  return (
    <RecordFormModal open onClose={onClose} title="Vendors">
      <div className="space-y-3">
        {vendors.isLoading && <div className="text-sm text-muted">Loading…</div>}
        {vendors.data?.items.length === 0 && editing !== "new" && (
          <div className="text-sm text-muted italic">No vendors yet. Add the places you buy from to track spend and reuse them across orders.</div>
        )}

        <ul className="space-y-2">
          {vendors.data?.items.map((v) => (
            <li key={v.id}>
              {editing === v.id ? (
                <VendorForm slug={activeSlug} vendor={v} onDone={() => { setEditing(null); invalidate(); }} onCancel={() => setEditing(null)} />
              ) : (
                <div
                  onClick={() => setViewing(v.id)}
                  className="flex items-center gap-3 rounded-lg border border-line dark:border-slate-700 p-3 cursor-pointer hover:border-accent transition"
                >
                  <span className="grid place-items-center w-7 h-7 rounded bg-accent/85 text-xs font-bold text-mortar-50 dark:text-slate-900 shrink-0">
                    {entityInitial(v.name)}
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-content dark:text-mortar-100 truncate">{v.name}</div>
                    <div className="text-xs text-muted">
                      {v.order_count} order{v.order_count === 1 ? "" : "s"}
                      {v.total_spend > 0 && ` · ${money(v.total_spend)} spent`}
                      {v.lead_time_days != null && ` · ~${v.lead_time_days}d lead`}
                    </div>
                  </div>
                  {v.website && (
                    <a href={safeHref(v.website)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-xs text-accent hover:underline shrink-0">site ↗</a>
                  )}
                  <button type="button" onClick={(e) => { e.stopPropagation(); setEditing(v.id); }} className="text-xs text-muted hover:text-accent shrink-0">Edit</button>
                  {mayDelete && <button disabled={remove.isPending} title="Delete vendor"
                    type="button"
                    onClick={async (e) => {
                      e.stopPropagation();
                      if (await confirm({ title: `Delete "${v.name}"?`, message: "Orders linked to this vendor keep their vendor name but lose the link.", confirmLabel: "Delete", destructive: true })) {
                        remove.mutate(v.id);
                      }
                    }}
                    className="text-slate-300 hover:text-red-500 shrink-0"
                    aria-label="Delete vendor"
                  >
                    <Trash2 size={15} />
                  </button>}
                </div>
              )}
            </li>
          ))}
        </ul>

        {editing === "new" ? (
          <VendorForm slug={activeSlug} onDone={() => { setEditing(null); invalidate(); }} onCancel={() => setEditing(null)} />
        ) : (
          <button type="button" onClick={() => setEditing("new")} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md bg-slate-700 hover:bg-slate-600 text-mortar-50">
            <Plus size={14} /> Add vendor
          </button>
        )}
      </div>
    </RecordFormModal>
  );
}

function VendorDetailPane({
  slug,
  vendorId,
  onBack,
  onOpenOrder,
  onChanged,
}: {
  slug: string;
  vendorId: string;
  onBack: () => void;
  onOpenOrder: (orderId: string) => void;
  onChanged: () => void;
}) {
  const [edit, setEdit] = useState(false);
  const vendor = useQuery({
    queryKey: ["vendor", slug, vendorId],
    queryFn: () => api.getVendor(slug, vendorId),
    enabled: !!vendorId,
  });
  const v = vendor.data;
  const toast = useToast();
  const setField = useMutation({
    mutationFn: (metadata: Record<string, unknown>) => api.updateVendor(slug, vendorId, editOf(v, { metadata })),
    onSuccess: () => {
      void vendor.refetch();
      onChanged();
    },
    onError: (e: unknown) => toast.error(`Couldn't save that change: ${errorSentence(e)}`),
  });
  const back = (
    <button onClick={onBack} className="text-xs text-muted hover:text-accent inline-flex items-center gap-1">
      <ChevronRight size={12} className="rotate-180" /> All vendors
    </button>
  );
  if (edit && v) {
    return (
      <div className="space-y-3">
        {back}
        <VendorForm
          slug={slug}
          vendor={v}
          onDone={() => {
            setEdit(false);
            onChanged();
            void vendor.refetch();
          }}
          onCancel={() => setEdit(false)}
        />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {back}
      {vendor.isLoading || !v ? (
        <div className="text-sm text-muted">Loading…</div>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <span className="grid place-items-center w-10 h-10 rounded-lg bg-accent/85 text-sm font-bold text-mortar-50 dark:text-slate-900 shrink-0">
              {entityInitial(v.name)}
            </span>
            <div className="min-w-0">
              <div className="text-lg font-bold text-content dark:text-mortar-100 truncate">{v.name}</div>
              {v.website && (
                <a href={safeHref(v.website)} target="_blank" rel="noreferrer" className="text-xs text-accent hover:underline">
                  {v.website.replace(/^https?:\/\//, "")} ↗
                </a>
              )}
            </div>
            <div className="flex-1" />
            <button onClick={() => setEdit(true)} className="text-xs text-muted hover:text-accent shrink-0">
              Edit
            </button>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <StatCard label="Orders" value={String(v.order_count)} />
            <StatCard label="Total spent" value={money(v.total_spend) ?? "$0.00"} />
            <StatCard label="Lead time" value={v.lead_time_days != null ? `${v.lead_time_days}d` : "—"} />
          </div>

          {(v.account_number || v.contact || v.notes) && (
            <dl className="text-xs space-y-1">
              {v.account_number && (
                <div className="flex gap-2">
                  <dt className="text-faint w-20 shrink-0">Account #</dt>
                  <dd className="text-content dark:text-mortar-100">{v.account_number}</dd>
                </div>
              )}
              {v.contact && (
                <div className="flex gap-2">
                  <dt className="text-faint w-20 shrink-0">Contact</dt>
                  <dd className="text-content dark:text-mortar-100">{v.contact}</dd>
                </div>
              )}
              {v.notes && (
                <div className="flex gap-2">
                  <dt className="text-faint w-20 shrink-0">Notes</dt>
                  <dd className="text-muted">{v.notes}</dd>
                </div>
              )}
            </dl>
          )}

          {/* The vendor's own fields, as a bundle or a person defines them. */}
          <CustomFieldsPanel
            entityKind="purchases:vendor"
            entityId={v.id}
            values={v.metadata ?? {}}
            onCommit={(name, value) => setField.mutate({ [name]: value })}
          />

          <div>
            <div className="text-[10px] uppercase tracking-widest text-accent mb-2">orders ({v.orders.length})</div>
            {v.orders.length === 0 ? (
              <div className="text-xs text-faint italic">No orders from this vendor yet.</div>
            ) : (
              <ul className="space-y-1">
                {v.orders.map((o) => (
                  // An anchor per order, so anything that knows an order id can
                  // link to THAT order rather than to this page. The browser
                  // does the scrolling; no code needed on this side.
                  <li key={o.id} id={`order-${o.id}`} className="scroll-mt-24">
                    <button
                      type="button"
                      onClick={() => onOpenOrder(o.id)}
                      className="w-full flex items-center gap-3 px-2.5 py-2 rounded-lg border border-line dark:border-slate-700 hover:border-accent hover:bg-subtle dark:hover:bg-slate-800/50 transition text-left"
                    >
                      <span className="font-mono text-xs text-muted w-24 shrink-0 truncate">{o.order_number || "—"}</span>
                      <StatusPill status={o.status} stockPending={o.stock_pending} />
                      <span className="text-xs text-muted flex-1 whitespace-nowrap">{fmtOrderDate(o.ordered_at) ?? ""}</span>
                      <span className="font-mono text-xs text-content dark:text-mortar-100">{money(o.total, o.currency) ?? "—"}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* History, Links, Photos and files, Tags: what every record's own
              page carries (#5954). */}
          <ContributedDetailPanels target="purchases:vendor" ctx={{ slug, entityId: v.id, entityTitle: v.name }} />
        </>
      )}
    </div>
  );
}

function VendorForm({
  slug,
  vendor: shown,
  onDone,
  onCancel,
}: {
  slug: string;
  vendor?: VendorSummary;
  onDone: () => void;
  onCancel: () => void;
}) {
  const vendor = useRecordAsOpened(shown);
  const toast = useToast();
  const [name, setName] = useState(vendor?.name ?? "");
  const [website, setWebsite] = useState(vendor?.website ?? "");
  const [account, setAccount] = useState(vendor?.account_number ?? "");
  const [contact, setContact] = useState(vendor?.contact ?? "");
  const [lead, setLead] = useState(vendor?.lead_time_days != null ? String(vendor.lead_time_days) : "");
  const [notes, setNotes] = useState(vendor?.notes ?? "");

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        website: website.trim() || null,
        account_number: account.trim() || null,
        contact: contact.trim() || null,
        lead_time_days: lead.trim() ? Number(lead) : null,
        notes: notes.trim() || null,
      };
      return vendor ? api.updateVendor(slug, vendor.id, editOf(vendor, body)) : api.createVendor(slug, body);
    },
    onSuccess: () => { toast.success(vendor ? "Vendor updated." : "Vendor added."); onDone(); },
    onError: (e: unknown) => toast.error(errorSentence(e, "Couldn't save.")),
  });

  return (
    <form
      className="rounded-lg border border-line dark:border-slate-700 p-3 space-y-2"
      onSubmit={(e) => { e.preventDefault(); if (name.trim()) save.mutate(); }}
    >
      <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Vendor name *" className="input" />
      <FieldPack items={[
        {
          need: fieldNeed("website", { control: "text", label: "Website (https://…)" }),
          node: (
            <input value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="Website (https://…)" className="input" />
          ),
        },
        {
          need: fieldNeed("account", { control: "text", label: "Account #" }),
          node: (
            <input value={account} onChange={(e) => setAccount(e.target.value)} placeholder="Account #" className="input" />
          ),
        },
        {
          need: fieldNeed("contact", { control: "text", label: "Contact (email / phone)" }),
          node: (
            <input value={contact} onChange={(e) => setContact(e.target.value)} placeholder="Contact (email / phone)" className="input" />
          ),
        },
        {
          need: fieldNeed("lead", { control: "text", label: "Lead time (days)" }),
          node: (
            <input value={lead} onChange={(e) => setLead(e.target.value.replace(/[^0-9]/g, ""))} placeholder="Lead time (days)" inputMode="numeric" className="input" />
          ),
        },
      ]} />
      <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes" className="input" />
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="px-2.5 py-1.5 rounded-md text-xs text-content dark:text-slate-300 hover:bg-subtle dark:hover:bg-slate-800">Cancel</button>
        <button type="submit" disabled={!name.trim() || save.isPending} className="px-2.5 py-1.5 rounded-md text-xs font-medium bg-slate-700 hover:bg-slate-600 text-mortar-50 disabled:opacity-50">{vendor ? "Save" : "Add"}</button>
      </div>
    </form>
  );
}
