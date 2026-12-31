import { useRunAction, useCan } from "@cobblr/platform-web";
// Registers its Home tile with platform-web's registerDashboardWidget seam when this UI bundle loads.
import "./DashboardWidget";
import { quantityNumber } from "@cobblr/platform-contract/quantity-number";
import { MovedUnderNote, downloadBlob, useMoneyCurrency, RecordFormModal, CollectionHeader, ContributedDetailPanels, MoneyInput, useRecordInPath, CustomFieldsPanel, FieldPack, fieldNeed, fieldPackControlClass, Modal, headerButton, useFieldDraft, useToast, useConfirm, usePageTitle, SearchInput, NumberField, QuantityField, editOf, useRecordEdits, subscribeWaitingWrites, browserOffline, useRecordAsOpened, CreateDraftNote, useCreateDraft, useListSearch, RecordGone, isRecordGone, ScanBox, onlyMatch, PrintFormButton, WhichCustomer } from "@cobblr/platform-web";
// sales UI — the host mounts <SalesUI /> at /sales. A list of sales orders; the
// detail modal carries the customer, line items (each an inventory part + qty +
// price), a running total, and the **Fulfill** button that decrements the sold
// parts from stock. Customers are managed from a header button. Modals for
// detail/create; toasts for feedback; destructive deletes confirm.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { BarChart3, ShoppingCart, Plus, Trash2, X, Users, PackageCheck, Truck, Copy, ExternalLink, Hammer, Settings } from "lucide-react";
import {
  SalesApi, SalesApiError, orderWriteKey,
  type SalesOrder, type SalesOrderStatus, type CustomerSummary, type PartOption, type FulfilDoor, type HistoryRow, type OrderSort, type Paged,
} from "./api.js";
import { OrderDocuments } from "./documents.js";
import { ReturnsPanel } from "./returns.js";
import { PaymentsPanel } from "./payments.js";
import { ParcelsPanel } from "./parcels.js";
import { HoldPanel } from "./holds.js";
import { SalesSummary } from "./summary.js";
import { IntakeSettings } from "./intake.js";
import { CustomerRelationship } from "./customer-relationship.js";
import { ReportsModal } from "./reports.js";
import { OnFile, SameNames, useOnFile } from "./same-name.js";
import { customerChoices } from "@cobblr/platform-contract/customer-choice";
import { shortChoiceWords, type ShortLine } from "@cobblr/platform-contract/short-count";
import { customerPoOf } from "@cobblr/platform-contract/order-po";
import { invoiceCsv, lineCannotAddUp, orderTotal } from "../invoice.js";
import { Link } from "react-router-dom";
import { fieldCurrency, formatStoredMoney, formatUnitPrice, linesTotalWords, notCountedWords, parseMoneyAmount } from "@cobblr/platform-contract/money";
import { PickToLight, useUnits } from "@cobblr/platform-web";
import type { LineAvailability } from "../availability.js";
import { safeHref } from "@cobblr/platform-contract/safe-href";
import { errorSentence } from "@cobblr/platform-web";
import { copyText } from "@cobblr/platform-web/copy-text";

export const navItems = [{ label: "Sales", path: "/sales", icon: ShoppingCart }];

const STATUSES: SalesOrderStatus[] = ["draft", "confirmed", "fulfilled", "shipped", "closed", "cancelled"];
const SORTS: Array<[OrderSort, string]> = [["newest", "Newest first"], ["oldest", "Oldest first"], ["customer", "Customer A to Z"], ["number", "Order number"]];
const PAGE = 50;

/** The value, once it has stopped changing for a moment: a search box asks
 *  the server once per pause, not once per key. */
function useSettled<T>(value: T, ms = 250): T {
  // DRAFT-OK: not a record's value; the effect below follows every change
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** Pages of a list route, fetched as the person asks for more, with the
 *  server's count of the whole. */
function usePagedList<T>(key: unknown[], fetchPage: (offset: number) => Promise<Paged<T>>) {
  const q = useInfiniteQuery({
    queryKey: key,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    getNextPageParam: (last, all) => (last.complete ? undefined : all.reduce((n, p) => n + p.items.length, 0)),
  });
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const total = q.data?.pages[0]?.total ?? items.length;
  return { ...q, items, total };
}

function ShowMore({ shown, total, more, loading, noun }: { shown: number; total: number; more: () => void; loading: boolean; noun: string }) {
  if (shown >= total) return null;
  return (
    <div className="flex items-center justify-center gap-3 pt-1 text-xs text-muted">
      <span>{shown} of {total} {noun}</span>
      <button type="button" onClick={more} disabled={loading} className="px-3 py-1.5 rounded border border-line dark:border-slate-600 hover:border-cobble-400 disabled:opacity-50">
        {loading ? "Loading…" : "Show more"}
      </button>
    </div>
  );
}

interface Props {
  orgSlug: string;
  getToken: () => string | null;
}

export function SalesUI({ orgSlug, getToken }: Props) {
  usePageTitle("Sales");
  const api = new SalesApi(orgSlug, getToken);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  // An order's address (/sales/<id>) opens it, and a customer's
  // (/sales/customers/<id>) opens the customers list at that customer.
  const [open, setOpen] = useRecordInPath("sales", { reserved: ["customers"] });
  const [customerInPath, setCustomerInPath] = useRecordInPath("sales", { sub: "customers" });
  const [creating, setCreating] = useState(false);
  const [customersList, setCustomersList] = useState(false);
  const [reportsOpen, setReportsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const customersOpen = customersList || !!customerInPath;
  const setCustomersOpen = (v: boolean) => {
    setCustomersList(v);
    if (!v && customerInPath) setCustomerInPath(null);
  };

  const [search, setSearch] = useListSearch("q");
  const [status, setStatus] = useState<SalesOrderStatus | "">("");
  const [sort, setSort] = useState<OrderSort>("newest");
  // One month of orders by the day they were made, "" for all (#8786).
  const [month, setMonth] = useState("");
  const q = useSettled(search.trim());
  const orders = usePagedList(["sales-orders", orgSlug, q, status, sort, month], (offset) => api.listOrders({ q, status, sort, month, offset, limit: PAGE }));
  const narrowed = Boolean(q || status || month);
  const [exportingFile, setExportingFile] = useState(false);
  const exportForAccountant = async () => {
    setExportingFile(true);
    try {
      downloadBlob(await api.accountingCsv({ q, status, month }), `sales-for-accountant-${month || "all"}.csv`);
    } catch (e) {
      toast.error(errorSentence(e));
    } finally {
      setExportingFile(false);
    }
  };

  const del = useMutation({
    mutationFn: (id: string) => api.deleteOrder(id),
    onSuccess: () => { toast.success("Order deleted"); void qc.invalidateQueries({ queryKey: ["sales-orders", orgSlug] }); },
    onError: (e) => toast.error(errorSentence(e)),
  });

  return (
    <div className="space-y-4 max-w-4xl">
      <CollectionHeader
        title="sales"
        kind="sales:order"
        count={orders.data ? `${orders.items.length} of ${orders.total}` : undefined}
        search={<SearchInput value={search} onChange={setSearch} placeholder="search…" aria-label="Search orders" wrapperClassName="w-48 max-sm:w-full max-sm:flex-1" />}
        filters={
          <>
            <select value={status} onChange={(e) => setStatus(e.target.value as SalesOrderStatus | "")} aria-label="Status" className="rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1 text-xs">
              <option value="">Any status</option>
              {STATUSES.map((st) => <option key={st} value={st}>{st}</option>)}
            </select>
            <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} aria-label="Month" className="rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1 text-xs" />
            <select value={sort} onChange={(e) => setSort(e.target.value as OrderSort)} aria-label="Sort" className="rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1 text-xs">
              {SORTS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </>
        }
        actions={
          <>
            <button type="button" disabled={exportingFile} onClick={() => void exportForAccountant()} className={headerButton()} title="One row per order with its total, refunds and what is owed, for the orders shown">
              Export for accountant
            </button>
            <button type="button" onClick={() => setReportsOpen(true)} className={headerButton()}>
              <BarChart3 size={14} /> Reports
            </button>
            <button type="button" onClick={() => setCustomersOpen(true)} className={headerButton()}>
              <Users size={14} /> Customers
            </button>
            <button title="Sales settings" type="button" onClick={() => setSettingsOpen(true)} className={headerButton()} aria-label="Sales settings">
              <Settings size={14} />
            </button>
            <button type="button" onClick={() => setCreating(true)} className={headerButton("primary")}>
              <Plus size={14} /> New order
            </button>
          </>
        }
      />

      <SalesSummary api={api} orgSlug={orgSlug} q={q} status={status} month={month} />

      {orders.isLoading && <div className="text-sm text-muted">Loading…</div>}
      {orders.isError && <div className="text-sm text-red-600 dark:text-red-400">The orders could not be loaded: {orders.error instanceof Error ? orders.error.message : String(orders.error)}</div>}
      {orders.data && orders.items.length === 0 && !narrowed && (
        <div className="text-sm text-muted italic">No sales orders yet. Create one - add what you sold, then Fulfill to draw it down from stock.</div>
      )}
      {orders.data && orders.items.length === 0 && narrowed && (
        <div className="text-sm text-muted italic">No orders match{q ? ` "${q}"` : ""}{status ? ` with status ${status}` : ""}{month ? ` in ${month}` : ""}.</div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {orders.items.map((o) => (
          <OrderCard
            key={o.id}
            order={o}
            onOpen={() => setOpen(o.id)}
            onDelete={async () => {
              if (await confirm({ title: `Delete this order?`, message: "Removes the order and its line items. Stock already fulfilled is not restored.", confirmLabel: "Delete", destructive: true })) {
                del.mutate(o.id);
              }
            }}
          />
        ))}
      </div>
      <ShowMore shown={orders.items.length} total={orders.total} more={() => void orders.fetchNextPage()} loading={orders.isFetchingNextPage} noun="orders" />

      {creating && <NewOrderModal api={api} orgSlug={orgSlug} getToken={getToken} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setOpen(id); }} />}
      {open && <OrderDetailModal api={api} orgSlug={orgSlug} orderId={open} onClose={() => setOpen(null)} />}
      {settingsOpen && <SalesSettingsModal api={api} onClose={() => setSettingsOpen(false)} />}
      {reportsOpen && <ReportsModal api={api} orgSlug={orgSlug} onClose={() => setReportsOpen(false)} />}
      {customersOpen && <CustomersModal api={api} initialEditing={customerInPath} onClose={() => setCustomersOpen(false)} />}
    </div>
  );
}

const PAUSED_WORDS: Record<string, string> = {
  busy: "Your tracking service said it was busy, so Cobblr is leaving it alone for a while.",
  quota_exhausted: "Your tracking service is at capacity. Cobblr will try again tomorrow.",
  not_connected: "You have no parcel tracking connected. Add one under Your account, Connections (your own bridge works).",
  no_driver: "Cobblr cannot follow parcels from this carrier yet.",
};

/** Sales settings: "Follow parcels I send". Off until a person turns it on;
 *  it then asks with their own tracking connection, never one Cobblr pays for. */
function SalesSettingsModal({ api, onClose }: { api: SalesApi; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const follow = useQuery({ queryKey: ["sales-follow-parcels"], queryFn: () => api.followParcels() });
  const set = useMutation({
    mutationFn: (on: boolean) => api.setFollowParcels(on),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["sales-follow-parcels"] }),
    onError: (e) => toast.error(errorSentence(e)),
  });
  const closeDelivered = useMutation({
    mutationFn: (on: boolean) => api.setCloseDelivered(on),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["sales-follow-parcels"] }),
    onError: (e) => toast.error(errorSentence(e)),
  });
  const check = useMutation({
    mutationFn: () => api.checkParcelsNow(),
    onSuccess: (r) => {
      toast.success(r.asked === 0 ? "Nothing due to check right now" : `Checked ${r.asked} parcel${r.asked === 1 ? "" : "s"}${r.delivered ? `, ${r.delivered} delivered` : ""}`);
      void qc.invalidateQueries({ queryKey: ["sales-follow-parcels"] });
      void qc.invalidateQueries({ queryKey: ["sales-orders"] });
    },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const f = follow.data;
  return (
    <Modal open onClose={onClose} title="Sales settings" size="md">
      <div className="space-y-3 text-sm">
        <label className="flex items-start gap-3">
          <input type="checkbox" className="mt-1" checked={!!f?.on} disabled={!f || set.isPending} onChange={(e) => set.mutate(e.target.checked)} />
          <span>
            <span className="font-medium text-content dark:text-mortar-100">Follow parcels I send</span>
            <span className="block text-xs text-muted">
              Cobblr asks where each shipped order's parcel is a few times a day, and marks the order delivered when the carrier says so. It uses your own
              tracking connection (your bridge, if you have one), never one Cobblr pays for, and stops two days after the delivered scan.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-3">
          <input type="checkbox" className="mt-1" checked={f?.close_delivered_orders ?? true} disabled={!f || closeDelivered.isPending} onChange={(e) => closeDelivered.mutate(e.target.checked)} />
          <span><span className="font-medium text-content dark:text-mortar-100">Close delivered orders automatically</span>
            <span className="block text-xs text-muted">When a delivery is recorded, close the order if it is paid and fully fulfilled. You get a notification with Undo. Parcel following still needs your tracking connection.</span>
          </span>
        </label>
        {f?.on && (
          <div className="rounded border border-line dark:border-slate-700 p-3 space-y-2">
            <div className="text-xs text-muted">Following {f.following ?? 0} parcel{f.following === 1 ? "" : "s"} that have not been delivered yet.</div>
            {f.paused_reason && <div className="text-xs text-amber-700 dark:text-amber-300">{PAUSED_WORDS[f.paused_reason]}</div>}
            <button type="button" onClick={() => check.mutate()} disabled={check.isPending} className="px-3 py-1.5 text-xs rounded border border-line dark:border-slate-600 disabled:opacity-50">
              {check.isPending ? "Checking…" : "Check now"}
            </button>
          </div>
        )}
        <IntakeSettings api={api} />
      </div>
    </Modal>
  );
}

function StatusPill({ status }: { status: SalesOrderStatus }) {
  const tone =
    status === "fulfilled" || status === "shipped" ? "bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300"
    : status === "cancelled" ? "bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-300"
    : status === "closed" ? "bg-slate-100 dark:bg-slate-800 text-slate-500"
    : "bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300";
  return <span className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-medium ${tone}`}>{status}</span>;
}

function OrderCard({ order, onOpen, onDelete }: { order: SalesOrder; onOpen: () => void; onDelete: () => void }) {
  return (
    <div className="rounded-lg border border-line dark:border-slate-700 p-3 hover:border-cobble-400 transition group">
      <div className="flex items-start justify-between gap-[8px]">
        <button type="button" onClick={onOpen} className="text-left min-w-0">
          <div className="font-medium text-content dark:text-mortar-100 truncate">{order.customer_name || order.order_number || "(no customer)"}</div>
          <div className="text-xs text-muted mt-0.5 flex flex-wrap items-center gap-x-2">
            <StatusPill status={order.status} />
            {order.delivered_at && <span className="text-moss-700 dark:text-moss-300">delivered {new Date(order.delivered_at).toLocaleDateString()}</span>}
            {order.order_number && order.customer_name && <span>{order.order_number}</span>}
            {order.what && <span className="min-w-0 truncate">{order.what}</span>}
            {order.currency && order.status !== "cancelled" && typeof order.net_total === "number" && <span data-testid="order-card-amount" className="tabular-nums text-content dark:text-mortar-100">{formatStoredMoney(order.net_total, "amount", { currency: order.currency })}</span>}
            {order.status !== "cancelled" && (order.impossible_lines ?? 0) > 0 && <span data-testid="order-card-not-counted" className="text-ember-600 dark:text-ember-400">{notCountedWords(order.impossible_lines!)}</span>}
            {order.status !== "cancelled" && order.paid && <span className="text-moss-700 dark:text-moss-300">paid</span>}
            {order.status !== "cancelled" && !order.paid && typeof order.owed === "number" && order.owed > 0 && <span className="text-amber-700 dark:text-amber-300">owed</span>}
            {typeof order.refund_due === "number" && order.refund_due > 0 && <span data-testid="order-card-refund-due" className="font-medium text-ember-700 dark:text-ember-300">refund due</span>}
          </div>
        </button>
        <button title="Delete order" type="button" onClick={onDelete} className="text-slate-300 hover:text-red-500 hover-reveal transition shrink-0" aria-label="Delete order">
          <Trash2 size={15} />
        </button>
      </div>
    </div>
  );
}

export function NewOrderModal({ api, orgSlug, onClose, onCreated, getToken }: { api: SalesApi; orgSlug: string; onClose: () => void; onCreated: (id: string) => void; getToken?: () => string | null }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [customerId, setCustomerId] = useState<string | null>(null);
  const [customerName, setCustomerName] = useState("");
  const [orderNumber, setOrderNumber] = useState("");
  // What was typed before a reload or a stray close comes back, per workspace
  // and person, until the order is made (#4115, useCreateDraft).
  const draft = useCreateDraft({
    form: "sales:new-order",
    slug: orgSlug,
    token: getToken?.() ?? null,
    values: { customerId, customerName, orderNumber },
    empty: { customerId: null, customerName: "", orderNumber: "" },
    restore: (v) => {
      setCustomerId(typeof v.customerId === "string" ? v.customerId : null);
      setCustomerName(String(v.customerName ?? ""));
      setOrderNumber(String(v.orderNumber ?? ""));
    },
  });

  const create = useMutation({
    mutationFn: (whose: { customer_id?: string; new_customer?: boolean }) => api.createOrder({ customer_id: customerId, customer_name: customerName.trim() || null, order_number: orderNumber.trim() || null, ...whose }),
    onSuccess: (o) => { draft.clear(); toast.success("Order created"); void qc.invalidateQueries({ queryKey: ["sales-orders", orgSlug] }); onCreated(o.id); },
    onError: (e) => { if (!customerChoices(e)) toast.error(errorSentence(e)); },
  });
  const which = customerChoices(create.error);

  return (
    <RecordFormModal open onClose={onClose} title="New sales order">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); create.mutate({}); }}>
        <CreateDraftNote draft={draft} />
        <FieldPack items={[
          {
            need: fieldNeed("customer", { control: "picker", label: "Customer" }),
            node: (
              <div>
                <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Customer</span>
                <CustomerPicker api={api} customerId={customerId} customerName={customerName} onChange={(id, name) => { setCustomerId(id); setCustomerName(name); }} />
              </div>
            ),
          },
          {
            need: fieldNeed("order_number", { control: "text", label: "Order #" }),
            node: (
              <div>
                <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Order #</span>
                <input aria-label="Order number" value={orderNumber} onChange={(e) => setOrderNumber(e.target.value)} className="w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm" />
              </div>
            ),
          },
        ]} />
        {which && create.error && <WhichCustomer message={errorSentence(create.error)} choices={which} busy={create.isPending} onChoose={(c) => create.mutate({ customer_id: c.id })} onNew={() => create.mutate({ new_customer: true })} />}
        {create.isPending && browserOffline() && (
          <p role="status" data-testid="order-waiting" className="text-xs text-muted">No connection. This order is kept on this phone and created, once, when you are back online. Leave this open.</p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="px-3 py-1.5 text-xs rounded bg-subtle dark:bg-slate-800">Cancel</button>
          <button type="submit" disabled={create.isPending} className="px-3 py-1.5 text-xs rounded bg-cobble-600 text-white disabled:opacity-50">Create</button>
        </div>
      </form>
    </RecordFormModal>
  );
}

export function OrderDetailModal({ api, orgSlug, orderId, onClose }: { api: SalesApi; orgSlug: string; orderId: string; onClose: () => void }) {
  const canStartWork = useCan("sales:start-order-work");
  const qc = useQueryClient();
  const toast = useToast();
  const currency = useMoneyCurrency();
  const [exporting, setExporting] = useState(false);
  const exportOrder = async () => {
    setExporting(true);
    try {
      const order = await api.getOrder(orderId);
      downloadBlob(new Blob([invoiceCsv({ ...order, ...(order.money ? { money: order.money } : {}) }, currency)], { type: "text/csv;charset=utf-8" }), `invoice-${order.id}.csv`);
    } catch (e) { toast.error(errorSentence(e)); }
    finally { setExporting(false); }
  };
  const detail = useQuery({ queryKey: ["sales-order", orderId], queryFn: () => api.getOrder(orderId) });
  const edits = useRecordEdits(detail.data);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["sales-order", orderId] });
    void qc.invalidateQueries({ queryKey: ["sales-orders", orgSlug] });
    void qc.invalidateQueries({ queryKey: ["sales-owed", orgSlug] });
    void qc.invalidateQueries({ queryKey: ["sales-order-history", orderId] });
  };
  const update = useMutation({
    mutationKey: orderWriteKey(orderId),
    // Judged against the order as this page shows it (#7925).
    mutationFn: (patch: Partial<SalesOrder>) => edits(patch, (e) => api.updateOrder(orderId, e)),
    onSuccess: (r) => { if (r.credit_warning) toast.error(r.credit_warning); invalidate(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const [waitingLines, setWaitingLines] = useState(() => api.waitingLines(orderId));
  useEffect(() => {
    const read = () => setWaitingLines(api.waitingLines(orderId));
    read();
    return subscribeWaitingWrites(read);
  }, [api, orderId]);
  const addItem = useMutation({
    mutationKey: orderWriteKey(orderId),
    mutationFn: (b: { part_id: string | null; description: string | null; qty: number; unit_price: number | null }) => api.addItem(orderId, { ...b, metadata: { currency: fieldCurrency(detail.data?.metadata, "total", currency) } }),
    onSuccess: invalidate,
    onError: (e) => toast.error(errorSentence(e)),
  });
  const removeItem = useMutation({
    mutationKey: orderWriteKey(orderId),
    mutationFn: (itemId: string) => api.removeItem(orderId, itemId),
    onSuccess: invalidate,
    onError: (e) => toast.error(errorSentence(e)),
  });
  const updateItem = useMutation({
    mutationKey: orderWriteKey(orderId),
    mutationFn: (m: { itemId: string; body: { qty?: number; unit_price?: number | null } }) => api.updateItem(orderId, m.itemId, editOf(detail.data?.items.find((it) => it.id === m.itemId), m.body)),
    onSuccess: invalidate,
    onError: (e) => toast.error(errorSentence(e)),
  });
  const confirm = useConfirm();
  // A short order is refused with a sentence and its doors (make more, ship
  // what you have). They stay on the order, where the decision is made,
  // rather than in a toast that leaves with them.
  const [short, setShort] = useState<{ message: string; doors: FulfilDoor[] } | null>(null);
  const fulfill = useMutation({
    mutationFn: (ship: "all" | "available") => api.fulfillOrder(orderId, ship),
    onSuccess: (r) => {
      setShort(null);
      if (r.credit_warning) toast.error(r.credit_warning);
      const n = r.decremented.reduce((a, d) => a + d.qty, 0);
      toast.success(r.complete ? `Fulfilled: ${n} taken from stock` : `Shipped ${n} from stock. The rest of the order is still open.`);
      invalidate();
    },
    onError: (e) => {
      if (e instanceof SalesApiError && e.doors.length > 0) setShort({ message: errorSentence(e), doors: e.doors });
      else toast.error(errorSentence(e));
    },
  });

  const [shipping, setShipping] = useState(false);
  // Cancel: an order that shipped is asked whether it came back first.
  const [askReturned, setAskReturned] = useState<string | null>(null);
  const cancel = useMutation({
    mutationFn: (returned?: boolean) => api.cancelOrder(orderId, returned),
    onSuccess: (r) => {
      setAskReturned(null);
      const back = r.restocked.reduce((n, x) => n + x.qty, 0);
      toast.success(back > 0 ? `Order cancelled: ${back} put back in stock` : "Order cancelled", {
        actionLabel: "Undo",
        // UNDO: reinstating the order refuses once it changed after the cancel (#9419 audit part 1)
        onAction: async () => {
          await api.reinstateOrder(orderId, r);
          invalidate();
        },
      });
      invalidate();
    },
    onError: (e) => {
      if (e instanceof SalesApiError && e.code === "ask_returned") setAskReturned(errorSentence(e));
      else toast.error(errorSentence(e));
    },
  });
  // "Make this": a work order for the line's part, made for this order.
  const [making, setMaking] = useState<{ lineId: string; name: string; qty: number } | null>(null);
  const [makeRefusal, setMakeRefusal] = useState<{ message: string; doors: FulfilDoor[] } | null>(null);
  const make = useMutation({
    mutationFn: (m: { lineId: string; qty: number }) => api.makeLine(orderId, m.lineId, m.qty),
    onSuccess: (r) => {
      setMaking(null);
      setMakeRefusal(null);
      toast.success(r.reused ? `Now making ${r.qty} with ${r.buildName}` : `Put in to make: ${r.qty} with ${r.buildName}`);
      invalidate();
    },
    onError: (e) => {
      if (e instanceof SalesApiError && e.remedied) {
        setMaking(null);
        return;
      }
      if (e instanceof SalesApiError) setMakeRefusal({ message: errorSentence(e), doors: e.doors });
      else toast.error(errorSentence(e));
    },
  });
  // PRESS-ARGS: Start work needs only the accepted order id supplied by this sheet.
  const runWork = useRunAction();
  const [workSummary, setWorkSummary] = useState<string | null>(null);
  const startWork = useMutation({
    mutationFn: async () => {
      const outcome = await runWork({ actionId: "sales:start-order-work", entityKind: "sales:order", entityId: orderId, args: { order_id: orderId } }, { done: "Work planned" });
      return outcome.result as { ok: boolean; summary?: string; error?: string };
    },
    onSuccess: r => {
      if (!r.ok) { toast.error(r.error || "Work could not start."); return; }
      setWorkSummary(r.summary || "Work planned.");
      invalidate();
    },
    onError: e => toast.error(errorSentence(e)),
  });
  const d = detail.data;
  const reopen = useMutation({
    mutationFn: () => api.undoDeliveryClose(orderId),
    onSuccess: () => { invalidate(); toast.success("Order reopened. It will stay open until you close it."); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const fulfilled = d ? ["fulfilled", "shipped", "closed"].includes(d.status) : false;
  const shippable = d ? !["shipped", "closed", "cancelled"].includes(d.status) && d.items.length > 0 : false;

  return (
    <RecordFormModal open onClose={onClose} title={[d?.order_number, d?.customer_name].filter(Boolean).join(" · ") || "Sales order"}>
      <div className="space-y-4">
        {detail.isLoading && <div className="text-sm text-muted">Loading…</div>}
        {detail.isError && (isRecordGone(detail.error)
          ? <RecordGone slug={orgSlug} getToken={api.getToken} kind="sales:order" id={orderId} noun="order" kept={!!d} />
          : <p role="alert" className="text-sm text-ember-600 dark:text-ember-400">This order could not be read: {(detail.error as Error).message}</p>)}
        {d && (
          <>
            {/* Laid out by the platform's packer, as every record form is: a
                phone gets two columns where the fields fit and a row where one
                needs it, instead of a hand grid squeezing the customer picker. */}
            {d.credit_notice && <p role="alert" className="text-sm font-medium text-ember-700 dark:text-ember-300">{d.credit_notice}</p>}
            {d.source_ref && <p className="text-xs text-muted break-words">Source: {d.source_name}, order {d.source_ref}{d.source_url && /^https?:\/\//.test(d.source_url) && <> · <a href={safeHref(d.source_url)} target="_blank" rel="noopener noreferrer" className="underline">Open source order</a></>}</p>}
            {d.metadata?.order_email && typeof d.metadata.order_email === "object" && "text" in d.metadata.order_email && <section aria-label="Original order email" className="rounded border border-line p-3 space-y-2">
              <h3 className="font-medium">Original order email</h3>
              <p className="text-sm break-words">{String((d.metadata.order_email as Record<string, unknown>).subject || "")}</p>
              <pre className="text-xs whitespace-pre-wrap break-words font-sans">{String((d.metadata.order_email as Record<string, unknown>).text || "")}</pre>
              {d.status === "draft" && <button type="button" disabled={update.isPending} onClick={() => update.mutate({ status: "confirmed" })} className="rounded border border-line px-3 py-1.5">Confirm order</button>}
            </section>}
            {d.status === "confirmed" && canStartWork === true && <button type="button" disabled={startWork.isPending} onClick={() => startWork.mutate()} className="rounded border border-line px-3 py-2">Start work</button>}
            {workSummary && <p role="status" className="text-sm">{workSummary}</p>}
            <FieldPack
              className="gap-y-3 text-xs"
              items={[
                {
                  need: fieldNeed("customer", { control: "picker", label: "Customer" }),
                  node: (
                    <div>
                      <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Customer</span>
                      <CustomerPicker api={api} customerId={d.customer_id} customerName={d.customer_name ?? ""} onChange={(id, name) => update.mutate({ customer_id: id, customer_name: name || null })} />
                    </div>
                  ),
                },
                {
                  need: fieldNeed("status", { control: "choice", label: "Status", choices: STATUSES }),
                  node: (
                    <div>
                      <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Status</span>
                      <select aria-label="Status" value={d.status} onChange={(e) => (e.target.value === "cancelled" ? cancel.mutate(undefined) : update.mutate({ status: e.target.value as SalesOrderStatus }))} className="w-full min-w-0 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm">
                        {STATUSES.map((st) => <option key={st} value={st}>{st}</option>)}
                      </select>
                    </div>
                  ),
                },
                {
                  need: fieldNeed("order_number", { control: "text", label: "Order number", valueLength: (d.order_number ?? "").length }),
                  node: <OrderNumberField value={d.order_number ?? ""} onSave={(order_number, refused) => update.mutate({ order_number }, { onError: refused })} />,
                },
                {
                  need: fieldNeed("order_date", { control: "date", label: "Order date" }),
                  node: <OrderDateField value={d.order_date ? d.order_date.slice(0, 10) : ""} onSave={(order_date) => update.mutate({ order_date })} />,
                },
                {
                  need: fieldNeed("due_date", { control: "date", label: "Wanted by" }),
                  node: <OrderDateField label="Wanted by" value={d.due_date ? d.due_date.slice(0, 10) : ""} onSave={(due_date) => update.mutate({ due_date })} />,
                },
                {
                  need: fieldNeed("customer_po", { control: "text", label: "Customer PO", valueLength: (customerPoOf(d.metadata) ?? "").length }),
                  node: <CustomerPoField value={customerPoOf(d.metadata) ?? ""} onSave={(customer_po, refused) => update.mutate({ metadata: { customer_po } }, { onError: refused })} />,
                },
                {
                  need: { key: "shipping_address", minPx: 200, full: true },
                  node: <ShipToField value={d.shipping_address ?? ""} onSave={(shipping_address) => update.mutate({ shipping_address })} />,
                },
              ]}
            />

            {/* The order's own fields: whatever a bundle adds to an order
                ("Due date", "Came in through"), editable here. */}
            <CustomFieldsPanel
              entityKind="sales:order"
              entityId={orderId}
              values={d.metadata ?? {}}
              hideNames={new Set(["due_date", "customer_po"])}
              onCommit={(name, value) => update.mutate({ metadata: { [name]: value } })}
            />

            <PaymentsPanel api={api} order={d} />
            <HoldPanel api={api} order={d} />
            {d.status === "closed" && d.auto_closed_at && <div className="text-sm text-muted flex flex-wrap items-center gap-2">
              Closed automatically after delivery.
              <button type="button" disabled={reopen.isPending} onClick={() => reopen.mutate()} className="px-3 py-1.5 rounded border border-line dark:border-slate-600">Undo</button>
            </div>}
            {d.delivered_at && d.status === "shipped" && !d.paid && <p className="text-sm text-muted">Delivered. Record the payment when it is received.</p>}
            <OrderDocuments api={api} orderId={orderId} disabled={update.isPending || addItem.isPending || updateItem.isPending || removeItem.isPending} />
            <div className="flex flex-wrap gap-2">
              <PrintFormButton formId="sales:packing-slip" recordId={orderId} label="Packing slip" />
              <PrintFormButton formId="sales:certificate" recordId={orderId} label="Certificate" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={headerButton()} disabled={exporting || update.isPending || addItem.isPending || updateItem.isPending || removeItem.isPending} onClick={() => void exportOrder()}>Export CSV</button>
              <p className="w-full text-xs text-muted">Export CSV for your accounting tool.</p>
            </div>

            <PickToLight key={orderId} lines={d.items.flatMap(it => it.part_id ? [{ id: it.id, label: `${it.description || "Part"} (${it.qty})`, ref: { kind: "inventory:part", id: it.part_id } }] : [])} />
            {/* line items */}
            <div>
              <div className="flex items-baseline justify-between mb-1.5">
                <span className="text-[10px] uppercase tracking-widest text-muted">Line items</span>
                <span data-testid="order-total" className="text-sm font-semibold text-content dark:text-mortar-100">{linesTotalWords(orderTotal([...d.items, ...waitingLines.map((w) => ({ qty: w.qty, unit_price: w.unit_price ?? null, metadata: w.metadata }))], fieldCurrency(d.metadata, "total", currency)))}</span>
              </div>
              {d.items.length === 0 && waitingLines.length === 0 && <div className="text-sm text-muted italic">No line items yet. Add what was sold.</div>}
              {waitingLines.length > 0 && (
                <ul aria-label="Lines waiting to send" className="mb-1.5 divide-y divide-slate-100 dark:divide-slate-800 border border-dashed border-line dark:border-slate-700 rounded">
                  {waitingLines.map((w, i) => (
                    <li key={i} data-testid="waiting-line" className="flex flex-wrap items-center gap-x-3 px-3 py-2 text-sm">
                      <span className="flex-1 min-w-0 text-content dark:text-mortar-100">{w.description || "Line item"}</span>
                      <span className="text-xs text-muted tabular-nums">{w.qty} × {w.unit_price ?? "no price"}</span>
                      <span className="text-xs text-muted">waiting to send</span>
                    </li>
                  ))}
                </ul>
              )}
              <ul className="divide-y divide-slate-100 dark:divide-slate-800 border border-line dark:border-slate-700 rounded">
                {d.items.map((it) => {
                  // A line that can't add up stays correctable on a closed order, through the same rules as the route.
                  const cannotAddUp = lineCannotAddUp(it);
                  return (
                  <li key={it.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 text-sm group">
                    <span className="flex-1 min-w-0 text-content dark:text-mortar-100">
                      {it.description || (it.part_id ? "(part)" : "(item)")}
                      {cannotAddUp
                        ? <span className="block text-xs text-ember-600 dark:text-ember-400" data-testid="line-impossible">This number can't be right, so the line is not counted and the order can't read Paid until it's corrected.</span>
                        : parseMoneyAmount(it.unit_price) === null && <span className="block text-xs text-ember-600 dark:text-ember-400" data-testid="line-unpriced">No price yet</span>}
                      {!fulfilled && d.status !== "cancelled" && (() => {
                        const a = d.availability?.find((a) => a.line_id === it.id);
                        return a && Number.isFinite(Number(it.qty)) ? <LineStock ordered={Number(it.qty)} a={a} /> : null;
                      })()}
                    </span>
                    {fulfilled && !cannotAddUp ? (
                      <span className="text-xs text-muted tabular-nums">
                        {Number(it.qty)}{it.unit_price ? ` × ${formatUnitPrice(it.unit_price, { currency: fieldCurrency(it.metadata, "unit_price", fieldCurrency(d.metadata, "total", currency)) }) ?? ""}` : ""}
                      </span>
                    ) : (
                      // A line's quantity and price are the two things a
                      // customer changes their mind about; changing them used
                      // to mean removing the line and adding it again. The
                      // group wraps so the price drops under the quantity
                      // when enlarged text leaves no room beside it.
                      <span className="flex min-w-0 max-w-full flex-wrap items-center gap-1 text-xs text-muted">
                        <NumberCell
                          label={`How many ${it.description || "of this line"}`}
                          value={String(Number(it.qty))}
                          min={0.0001}
                          onSave={async (v) => { if (v !== null) await updateItem.mutateAsync({ itemId: it.id, body: { qty: v } }); }}
                        />
                        <UnitSuffix unit={d.availability?.find((a) => a.line_id === it.id)?.unit ?? null} />
                        <span aria-hidden>×</span>
                        <MoneyInput
                          ariaLabel={`Price each for ${it.description || "this line"}`}
                          currency={fieldCurrency(it.metadata, "unit_price", fieldCurrency(d.metadata, "total", currency))}
                          value={it.unit_price}
                          storage="amount"
                          onCommit={(v) => updateItem.mutate({ itemId: it.id, body: { unit_price: v } })}
                          className="w-28"
                        />
                      </span>
                    )}
                    {!fulfilled && it.part_id && Number(it.qty_fulfilled) > 0 && (
                      <span className="text-xs text-moss-700 dark:text-moss-300 tabular-nums">
                        {Number(it.qty_in_parcels ?? 0) > 0 && `${Number(it.qty_in_parcels)} shipped`}
                        {Number(it.qty_in_parcels ?? 0) > 0 && Number(it.qty_fulfilled) > Number(it.qty_in_parcels ?? 0) && ", "}
                        {Number(it.qty_fulfilled) > Number(it.qty_in_parcels ?? 0) && `${Number(it.qty_fulfilled) - Number(it.qty_in_parcels ?? 0)} taken from stock`}
                      </span>
                    )}
                    {it.part_id && (() => {
                      const wo = (d.work_orders ?? []).find((w) => w.output_part_id === it.part_id && w.status !== "cancelled");
                      const a = d.availability?.find((a) => a.line_id === it.id);
                      const makeButton = !fulfilled && d.status !== "cancelled" && (!a || a.short > 0) ? (
                        <button type="button"
                          onClick={() => setMaking({ lineId: it.id, name: it.description || "this part", qty: Math.max(1, a?.make_qty ?? Number(it.qty) - Number(it.qty_fulfilled || 0)) })}
                          className="inline-flex items-center gap-1 text-xs text-accent hover:underline">
                          <Hammer size={12} aria-hidden /> {wo && a ? `Make ${a.short} more` : "Make this"}
                        </button>
                      ) : null;
                      if (wo) {
                        return (
                          <>
                            <span className={"text-xs tabular-nums " + (wo.status === "done" ? "text-moss-700 dark:text-moss-300" : "text-muted")} data-testid="line-made">
                              {wo.status === "done" ? `${wo.made} made` : `${wo.made} of ${wo.qty} made`}
                            </span>
                            {wo.make_id && (
                              <Link to={`/makes/${wo.make_id}`} className="text-xs text-accent hover:underline" data-testid="line-make-link">
                                Make
                              </Link>
                            )}
                            {makeButton}
                          </>
                        );
                      }
                      return makeButton;
                    })()}
                    {(!fulfilled || (cannotAddUp && !(Number(it.qty_fulfilled) > 0))) && (
                      <button disabled={removeItem.isPending}
                        title={`Remove ${it.description || "line item"}`}
                        type="button"
                        onClick={async () => {
                          if (await confirm({ title: "Remove this line?", message: `${it.description || "This line"} comes off the order.`, confirmLabel: "Remove", destructive: true })) removeItem.mutate(it.id);
                        }}
                        className="text-slate-300 hover:text-red-500 hover-reveal"
                        aria-label={`Remove ${it.description || "line item"}`}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </li>
                  );
                })}
              </ul>
            </div>

            <ReturnsPanel api={api} order={d} />

            {askReturned && (
              <div role="alertdialog" aria-label="Was it returned?" className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3 space-y-2">
                <p className="text-sm text-content dark:text-mortar-100">{askReturned}</p>
                <div className="flex flex-wrap gap-2">
                  <button disabled={cancel.isPending} type="button" onClick={() => cancel.mutate(true)} className="px-3 py-1.5 text-xs rounded bg-cobble-600 text-white">Yes, it came back</button>
                  <button disabled={cancel.isPending} type="button" onClick={() => cancel.mutate(false)} className="px-3 py-1.5 text-xs rounded border border-line dark:border-slate-600">No, cancel it anyway</button>
                  <button type="button" onClick={() => setAskReturned(null)} className="px-3 py-1.5 text-xs rounded text-muted">Keep the order</button>
                </div>
              </div>
            )}

            {!fulfilled && <AddLineRow api={api} currency={fieldCurrency(d.metadata, "total", currency)} onAdd={(b) => { if (!browserOffline()) return addItem.mutateAsync(b); addItem.mutate(b); return Promise.resolve(); }} />}

            <div className="flex items-center justify-between pt-2 border-t border-line dark:border-slate-700">
              <span className="text-xs text-muted">
                {fulfilled ? `Fulfilled${d.fulfilled_at ? " " + new Date(d.fulfilled_at).toLocaleDateString() : ""}, stock already drawn down.` : "Fulfilling draws each line's part out of inventory stock."}
              </span>
              <button
                type="button"
                disabled={fulfilled || d.items.length === 0 || fulfill.isPending}
                onClick={() => fulfill.mutate("all")}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded bg-cobble-600 text-white hover:bg-cobble-700 disabled:opacity-50"
              >
                <PackageCheck size={15} /> Fulfill
              </button>
              {shippable && (
                <button
                  type="button"
                  onClick={() => setShipping(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded border border-line dark:border-slate-600 text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800"
                >
                  <Truck size={15} /> Ship
                </button>
              )}
            </div>
            {d.tracking_number && (
              <div className="text-xs text-muted">
                Shipped{d.carrier ? ` with ${d.carrier}` : ""}{d.shipped_at ? ` on ${new Date(d.shipped_at).toLocaleDateString()}` : ""}. Tracking number <span className="font-mono text-content dark:text-mortar-100">{d.tracking_number}</span>
              </div>
            )}
            <ParcelsPanel api={api} order={d} />
            {short && !fulfilled && (
              <div role="alert" className="rounded border border-ember-200 dark:border-ember-700 bg-ember-50 dark:bg-ember-900/30 px-3 py-2.5 space-y-2">
                <p className="text-sm text-content dark:text-mortar-100">{short.message}</p>
                <div className="flex flex-wrap gap-2">
                  {short.doors.map((door) =>
                    door.kind === "ship_available" ? (
                      <button
                        key="ship"
                        type="button"
                        disabled={fulfill.isPending}
                        onClick={() => fulfill.mutate("available")}
                        className="px-3 py-1.5 text-sm rounded bg-cobble-600 text-white hover:bg-cobble-700 disabled:opacity-50"
                      >
                        {door.label}
                      </button>
                    ) : door.kind === "make" ? (
                      <button
                        key={door.part_id}
                        type="button"
                        disabled={make.isPending}
                        onClick={() => make.mutate({ lineId: door.line_id, qty: door.qty })}
                        className="px-3 py-1.5 text-sm rounded border border-line dark:border-slate-600 text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800 disabled:opacity-50"
                      >
                        {door.label}
                      </button>
                    ) : null,
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {/* Tags and discussion, contributed at every kind. A record you
            open is a record somebody may want to say something about. */}
        <ContributedDetailPanels
          target="sales:order"
          ctx={{
            slug: orgSlug,
            entityId: orderId,
            entityTitle: d?.customer_name || d?.order_number || "Sales order",
            hints: { tracking_number: d?.tracking_number ?? undefined },
          }}
        />
        {d && <OrderHistory api={api} orderId={orderId} />}
      </div>
      {makeRefusal && (
        <Modal open onClose={() => setMakeRefusal(null)} title="Can't make this yet" size="sm">
          <div className="space-y-3">
            <p className="text-sm text-content dark:text-mortar-100">{makeRefusal.message}</p>
            <div className="flex flex-wrap gap-2">
              {makeRefusal.doors.map((door) =>
                door.kind === "add_build" ? (
                  <Link key="add" to={door.href} className="px-3 py-1.5 text-sm rounded bg-cobble-600 text-white hover:bg-cobble-700">{door.label}</Link>
                ) : null,
              )}
            </div>
          </div>
        </Modal>
      )}
      {making && (
        <RecordFormModal open onClose={() => setMaking(null)} title={`Make ${making.name}`}>
          <form
            className="space-y-3"
            onSubmit={(e) => { e.preventDefault(); make.mutate({ lineId: making.lineId, qty: making.qty }); }}
          >
            <label className="block">
              <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">How many</span>
              <NumberField
                min={1}
                integer
                value={making.qty}
                onChange={(n) => setMaking({ ...making, qty: n })}
                className="w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm"
              />
            </label>
            <p className="text-xs text-muted">A work order goes on the Builds schedule, made for this order. It closes by itself when that many good ones are made.</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setMaking(null)} className="px-3 py-2 text-sm rounded text-muted hover:bg-subtle dark:hover:bg-slate-800">Cancel</button>
              <button type="submit" disabled={make.isPending} className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded bg-cobble-600 text-white hover:bg-cobble-700 disabled:opacity-50">
                <Hammer size={15} /> Make
              </button>
            </div>
          </form>
        </RecordFormModal>
      )}
      {shipping && d && (
        <ShipDialog
          api={api}
          orderId={orderId}
          onClose={() => setShipping(false)}
          onShipped={() => { setShipping(false); invalidate(); }}
        />
      )}
    </RecordFormModal>
  );
}

/** The order's number, editable in place. Drafts through useFieldDraft so a
 *  number that changes under the open sheet (another tab, the assistant)
 *  replaces an untouched field rather than being shadowed by it. */
/** A number on a line, saved when you leave the box. Empty is "no value"
 *  only where that means something (a price not set yet). */
function NumberCell({ label, value, min, allowEmpty, onSave }: { label: string; value: string; min: number; allowEmpty?: boolean; onSave: (v: number | null) => Promise<void> }) {
  const f = useFieldDraft(value);
  const errorId = useId();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    const raw = f.draft.trim();
    if (saving) return;
    if (raw === value) { setError(null); return; }
    const n = raw === "" && allowEmpty ? null : Number(raw);
    if (n !== null && (raw === "" || !Number.isFinite(n) || n < min)) {
      setError(`Enter a quantity of at least ${min}.`);
      return;
    }
    if (!f.mayWrite()) return;
    setError(null);
    setSaving(true);
    try {
      await onSave(n);
      f.committed(raw);
    } catch {
      f.reset();
    } finally {
      setSaving(false);
    }
  };
  return (
    <span className="inline-flex min-w-0 flex-col items-end gap-1">
      <input
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        inputMode="decimal"
        disabled={saving}
        value={f.draft}
        onChange={(e) => { f.setDraft(e.target.value); setError(null); }}
        onBlur={() => { void save(); }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") { f.reset(); setError(null); }
        }}
        className="w-16 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-1.5 py-1 text-xs text-right tabular-nums"
      />
      {error && <span id={errorId} role="alert" className="max-w-48 text-xs text-ember-700 dark:text-ember-300">{error}</span>}
      <MovedUnderNote movedTo={f.movedTo} />
    </span>
  );
}

function OrderDateField({ value, onSave, label = "Order date" }: { value: string; onSave: (v: string | null) => void; label?: string }) {
  const f = useFieldDraft(value);
  return (
    <label className="block">
      <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">{label}</span>
      <input
        type="date"
        value={f.draft}
        onChange={(e) => {
          f.setDraft(e.target.value);
          // WRITES-ON-PICK: a date written the moment it is picked
          if (e.target.value !== value) {
            f.committed(e.target.value);
            onSave(e.target.value || null);
          }
        }}
        className={"rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm " + fieldPackControlClass}
      />
    </label>
  );
}

function ShipToField({ value, onSave }: { value: string; onSave: (v: string | null) => void }) {
  const f = useFieldDraft(value);
  const save = () => {
    const next = f.draft.trim();
    if (next === value.trim() || !f.mayWrite()) return;
    f.committed(next);
    onSave(next || null);
  };
  return (
    <label className="block">
      <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Ship to</span>
      <textarea
        rows={2}
        value={f.draft}
        placeholder="The address it goes to, if it is not the customer's own"
        onChange={(e) => f.setDraft(e.target.value)}
        onBlur={save}
        className="w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm"
      />
      <MovedUnderNote movedTo={f.movedTo} />
    </label>
  );
}

function OrderNumberField({ value, onSave }: { value: string; onSave: (v: string, refused: () => void) => void }) {
  const f = useFieldDraft(value);
  const save = () => {
    const next = f.draft.trim();
    if (!next || next === value) return f.reset();
    if (!f.mayWrite()) return;
    f.committed(next);
    // A number the order did not take must not stay on screen reading as saved.
    onSave(next, () => { f.committed(value); f.setDraft(value); });
  };
  return (
    <label className="block">
      <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Order number</span>
      <input
        value={f.draft}
        onChange={(e) => f.setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") f.reset();
        }}
        className="w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm font-mono"
      />
      <MovedUnderNote movedTo={f.movedTo} />
    </label>
  );
}

/** The customer's own order number: an invoice issued from here on carries it. */
function CustomerPoField({ value, onSave }: { value: string; onSave: (v: string, refused: () => void) => void }) {
  const f = useFieldDraft(value);
  const save = () => {
    const next = f.draft.trim();
    if (next === value.trim() || !f.mayWrite()) return;
    f.committed(next);
    onSave(next, () => { f.committed(value); f.setDraft(value); });
  };
  return (
    <label className="block">
      <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Customer PO</span>
      <input
        value={f.draft}
        maxLength={200}
        onChange={(e) => f.setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") f.reset();
        }}
        className="w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm"
      />
      <MovedUnderNote movedTo={f.movedTo} />
    </label>
  );
}

/** Ship: the tracking number, the words the customer will read shown first,
 *  Copy, and "Email the customer" only when this workspace can send it (its own
 *  outbound email is set up and the customer has an address). Nothing is
 *  emailed unless the box is ticked when Ship is pressed. */
export function ShipDialog({ api, orderId, onClose, onShipped }: { api: SalesApi; orderId: string; onClose: () => void; onShipped: () => void }) {
  const toast = useToast();
  const [tracking, setTracking] = useState("");
  const [typed, setTyped] = useState("");
  const [emailIt, setEmailIt] = useState(false);
  const [short, setShort] = useState<{ message: string; doors: FulfilDoor[] } | null>(null);
  // The preview follows the number a beat after typing stops, so the carrier
  // and link in the words are the ones the number implies.
  useEffect(() => {
    const t = setTimeout(() => setTracking(typed.trim()), 400);
    return () => clearTimeout(t);
  }, [typed]);
  const preview = useQuery({ queryKey: ["sales-ship-preview", orderId, tracking], queryFn: () => api.shipPreview(orderId, tracking) });
  const p = preview.data;
  const ship = useMutation({
    // What is in the field now, not the debounced copy the preview follows:
    // pressing Ship inside the 400 ms beat shipped the previous (empty) number (#7988).
    mutationFn: () => api.shipOrder(orderId, { tracking_number: typed.trim() || null, carrier: null, email_customer: emailIt && !!p?.email.available }),
    onSuccess: (r) => {
      if (r.email.asked && r.email.sent && r.email.status === "sent") toast.success(`${r.shipped === false ? "Parcel recorded" : "Shipped"}. ${r.email.to} was emailed.`);
      else if (r.email.asked && r.email.sent) toast.error(`Shipped, but ${r.email.to} cannot receive mail, so no email went.`);
      else if (r.email.asked && !r.email.sent) toast.error(`Shipped, but the email did not go: ${r.email.reason}`);
      else if (r.shipped === false) toast.success("Parcel recorded. The rest of the order is still open.");
      else toast.success("Shipped");
      onShipped();
    },
    onError: (e) => {
      if (e instanceof SalesApiError && e.doors.length > 0) setShort({ message: errorSentence(e), doors: e.doors });
      else toast.error(errorSentence(e));
    },
  });
  const copy = async () => {
    if (!p) return;
    if (await copyText(`${p.notice.subject}\n\n${p.notice.text}`)) toast.success("Copied the message");
    else toast.error("Could not copy. Select the text and copy it instead.");
  };

  return (
    <Modal open onClose={onClose} title="Ship this order" size="md">
      <div className="space-y-4">
        <label className="block">
          <span className="block text-[10px] uppercase tracking-widest text-faint dark:text-slate-500 mb-1">Tracking number</span>
          <input
            autoFocus
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="Paste the tracking number (optional)"
            className="w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm font-mono"
          />
        </label>
        {p?.carrier && (
          <div className="text-xs text-muted flex flex-wrap items-center gap-2">
            <span>Carrier: <span className="text-content dark:text-mortar-100">{p.carrier}</span></span>
            {p.lookup && (
              <a href={safeHref(p.lookup.url)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-accent hover:underline">
                {p.lookup.isCarrier ? `Track on ${p.lookup.via}` : `Look it up on ${p.lookup.via}`} <ExternalLink size={12} aria-hidden />
              </a>
            )}
          </div>
        )}

        <div>
          <div className="flex items-baseline justify-between mb-1">
            <span className="text-[10px] uppercase tracking-widest text-faint dark:text-slate-500">
              What the customer reads{p?.notice.to ? `, to ${p.notice.to}` : ""}
            </span>
            <button type="button" onClick={copy} disabled={!p} className="inline-flex items-center gap-1 text-xs text-accent hover:underline disabled:opacity-50">
              <Copy size={12} aria-hidden /> Copy
            </button>
          </div>
          <div className="rounded border border-line dark:border-slate-700 bg-subtle dark:bg-slate-800/60 px-3 py-2 text-sm">
            {preview.isLoading && <div className="text-faint">Writing the message…</div>}
            {p && (
              <>
                <div className="font-semibold text-content dark:text-mortar-100">{p.notice.subject}</div>
                <pre className="mt-1 whitespace-pre-wrap break-words font-sans text-content dark:text-mortar-100">{p.notice.text}</pre>
              </>
            )}
          </div>
        </div>

        {p && (p.email.available ? (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5" checked={emailIt} onChange={(e) => setEmailIt(e.target.checked)} />
            <span>
              Email the customer
              <span className="block text-xs text-muted">From {p.email.from}. Only when you press Ship with this ticked.</span>
            </span>
          </label>
        ) : (
          <p className="text-xs text-muted">{p.email.reason} Copy the message to send it yourself.</p>
        ))}

        {short && (
          <div role="alert" className="rounded border border-ember-200 dark:border-ember-700 bg-ember-50 dark:bg-ember-900/30 px-3 py-2.5 space-y-2">
            <p className="text-sm text-content dark:text-mortar-100">{short.message}</p>
            <div className="flex flex-wrap gap-2">
              {short.doors.filter((door) => door.kind === "make" && door.href).map((door) => (
                <Link key={door.kind === "make" ? door.part_id : "x"} to={door.kind === "make" ? door.href! : "#"} className="px-3 py-1.5 text-sm rounded border border-line dark:border-slate-600 text-content dark:text-mortar-100 hover:bg-subtle dark:hover:bg-slate-800">
                  {door.label}
                </Link>
              ))}
            </div>
            <p className="text-xs text-muted">An order ships once everything on it has come out of stock. To send part of it, use Fulfill's "Ship the ones you have" first.</p>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-line dark:border-slate-700">
          <button type="button" onClick={onClose} className="px-3 py-2 text-sm rounded text-muted hover:bg-subtle dark:hover:bg-slate-800">Cancel</button>
          <button
            type="button"
            onClick={() => ship.mutate()}
            disabled={ship.isPending || !p}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded bg-cobble-600 text-white hover:bg-cobble-700 disabled:opacity-50"
          >
            <Truck size={15} /> {emailIt && p?.email.available ? "Ship and email" : "Ship"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

const STATUS_WORD: Record<string, string> = {
  draft: "draft",
  confirmed: "confirmed",
  fulfilled: "fulfilled",
  shipped: "shipped",
  closed: "closed",
  cancelled: "cancelled",
};

/** One line per thing that happened, in words. */
function historyLine(h: HistoryRow): string {
  const d = h.detail ?? {};
  if (h.kind === "status") return h.from_status ? `Moved from ${STATUS_WORD[h.from_status] ?? h.from_status} to ${STATUS_WORD[h.to_status ?? ""] ?? h.to_status}` : `Created as ${STATUS_WORD[h.to_status ?? ""] ?? h.to_status}`;
  if (h.kind === "stock") {
    const taken = Array.isArray(d.taken) ? (d.taken as Array<{ qty: number }>).reduce((a, t) => a + Number(t.qty || 0), 0) : 0;
    return `${taken} taken from stock${d.complete ? "" : ", the rest still owed"}`;
  }
  if (h.kind === "invoice") {
    const choice = d.short_count === "bill_made" || d.short_count === "bill_ordered" ? d.short_count : null;
    return `Invoice ${String(d.number ?? "")} issued${choice && Array.isArray(d.short_lines) ? `. ${shortChoiceWords(choice, d.short_lines as ShortLine[])}` : ""}`;
  }
  if (h.kind === "payment") return d.undone ? "A payment was taken back" : `Payment of ${String(d.amount ?? "")} (${String(d.method ?? "other")}) recorded`;
  if (h.kind === "return") return d.undone ? "A return or refund was taken back" : "A return or refund was recorded";
  if (h.kind === "hold") return d.released ? `Stock released: ${String(d.why ?? "")}` : `Stock kept${d.until ? ` until ${String(d.until)}` : ""}`;
  if (h.kind === "work_order") return `Put in to make: ${String(d.qty ?? "")} with ${String(d.build_name ?? "a build")}`;
  if (h.kind === "shipped") return `Shipped${d.carrier ? ` with ${String(d.carrier)}` : ""}${d.tracking_number ? `, tracking ${String(d.tracking_number)}` : ""}`;
  if (h.kind === "email") {
    const to = String(d.to ?? "the customer");
    if (d.status === "sent") return `Emailed ${to}`;
    if (d.status === "skipped") return `Email to ${to} skipped: the address cannot receive mail`;
    return `Email to ${to} failed${d.error ? `: ${String(d.error)}` : ""}`;
  }
  return h.kind;
}

function OrderHistory({ api, orderId }: { api: SalesApi; orderId: string }) {
  const history = useQuery({ queryKey: ["sales-order-history", orderId], queryFn: () => api.orderHistory(orderId) });
  const rows = history.data?.items ?? [];
  if (rows.length === 0) return null;
  return (
    <div>
      <span className="block text-[10px] uppercase tracking-widest text-muted mb-1.5">History</span>
      <ol className="space-y-1">
        {rows.map((h) => (
          <li key={h.id} className="flex flex-wrap items-baseline gap-x-2 text-xs">
            <span className="text-content dark:text-mortar-100">{historyLine(h)}</span>
            <span className="text-faint">{h.by_name ? `${h.by_name} · ` : ""}{new Date(h.created_at).toLocaleString()}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** A line's amount and the shelf's, apart and each in the record's unit:
 *  "Ordered 0.5 m · 8.4 m in stock". It read "0.5 in stock", the part of the
 *  order stock covers, worded as the stock and with no unit (#6002). */
function LineStock({ ordered, a }: { ordered: number; a: LineAvailability }) {
  const units = useUnits();
  const amount = (n: number) => {
    const shown = quantityNumber(n);
    return !a.unit || a.unit.trim().toLowerCase() === "each" ? shown : units.format(n, a.unit);
  };
  const parts = [`Ordered ${amount(ordered)}`, `${amount(a.on_hand)} in stock`, ...(a.being_made > 0 ? [`${amount(a.being_made)} being made`] : []), ...(a.short > 0 ? [`${amount(a.short)} short`] : [])];
  return <span className="block text-xs text-muted" data-testid="line-availability">{parts.join(" · ")}</span>;
}

/** The measured unit beside a line's quantity ("m"); nothing for a count. */
function UnitSuffix({ unit }: { unit: string | null }) {
  const units = useUnits();
  const symbol = unit ? units.suffix(unit) : "";
  return symbol ? <span>{symbol}</span> : null;
}

export function AddLineRow({ api, currency, onAdd }: { api: SalesApi; currency: string; onAdd: (b: { part_id: string | null; description: string | null; qty: number; unit_price: number | null }) => Promise<unknown> }) {
  const saving = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // search-not-kept: a line's product picker inside an order, not the list's search.
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<PartOption | null>(null);
  const [desc, setDesc] = useState("");
  const [qty, setQty] = useState(1);
  const [price, setPrice] = useState<number | null>(null);
  const parts = useQuery({ queryKey: ["sales-part-search", q], queryFn: () => api.searchParts(q), enabled: q.length > 0 && !picked });

  async function submit() {
    if (saving.current) return;
    saving.current = true;
    setPending(true);
    setError(null);
    try {
      await onAdd({
        part_id: picked?.id ?? null,
        description: (picked?.title ?? desc).trim() || null,
        qty,
        unit_price: price,
      });
      setPicked(null); setQ(""); setDesc(""); setQty(1); setPrice(null);
    } catch (e) {
      setError(errorSentence(e, "The line could not be saved. Try again."));
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  // Without the mouse: the arrows walk the matches, picking one goes to the
  // count, and once a line is in, the cursor is back in the search box.
  const formRef = useRef<HTMLFormElement>(null);
  const toFocus = useRef<"search" | "qty" | null>(null);
  useEffect(() => {
    if (pending || !toFocus.current) return;
    formRef.current?.querySelector<HTMLInputElement>(toFocus.current === "qty" ? 'input[aria-label="Quantity"]' : 'input[type="search"]')?.focus();
    toFocus.current = null;
  }, [pending, picked]);
  function arrows(e: KeyboardEvent<HTMLElement>) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const matches = [...(formRef.current?.querySelectorAll<HTMLButtonElement>("button[data-match]") ?? [])];
    if (!matches.length) return;
    e.preventDefault();
    const at = matches.indexOf(document.activeElement as HTMLButtonElement);
    const next = e.key === "ArrowDown" ? at + 1 : at - 1;
    if (next < 0) formRef.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    else matches[Math.min(next, matches.length - 1)]!.focus();
  }
  const confirmScan = useConfirm();
  async function takeCode(code: string) {
    const found = await api.searchParts(code);
    let match = onlyMatch(found, code);
    if (!match && found.length === 1 && await confirmScan({ title: `Add ${found[0]!.title}?`, message: "This search result has no exact identifier match.", confirmLabel: "Add item" })) match = found[0]!;
    if (!match) {
      return { ok: false, message: found.length ? `${code}: several items match. Search for it below and pick one.` : `${code}: nothing you keep has that. Type it below to add it as text.` };
    }
    await onAdd({ part_id: match.id, description: match.title, qty: 1, unit_price: null });
    return { ok: true, message: `Added 1 × ${match.title}. Its price is not set.` };
  }

  return (
    <div className="space-y-2">
    <ScanBox label="Scan a code, or type a name and press Enter" onCode={takeCode} />
    <form ref={formRef} onKeyDown={arrows} aria-label="Add a line item" onSubmit={(e) => { e.preventDefault(); toFocus.current = "search"; void submit(); }}>
      <fieldset disabled={pending} className="min-w-0 rounded-lg border border-dashed border-line dark:border-slate-700 p-3 space-y-2">
        <div className="text-xs uppercase tracking-wide text-muted">Add a line item</div>
        <div className="relative">
          {picked ? (
            <div className="flex items-center gap-2">
              <span className="flex-1 text-sm text-content dark:text-mortar-100">{picked.title}</span>
              <button type="button" onClick={() => { setPicked(null); setQ(""); }} className="text-xs text-muted hover:text-accent">change</button>
            </div>
          ) : (
            <>
              <SearchInput
                value={q}
                onChange={(v) => { setQ(v); setDesc(v); }}
                placeholder="Search a part, or type a free-text item…"
                aria-label="Search a part, or type a free-text item"
              />
              {q.length > 0 && (parts.data?.length ?? 0) > 0 && (
                <div className="absolute z-10 mt-1 w-full rounded border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 shadow-lg max-h-48 overflow-auto">
                  {parts.data?.map((p) => (
                    <button key={p.id} type="button" data-match onClick={() => { toFocus.current = "qty"; setPicked(p); setQ(p.title); }} className="w-full text-left px-3 py-2 text-sm hover:bg-subtle dark:hover:bg-slate-800">
                      {p.title}{p.subtitle && <span className="text-xs text-muted ml-2">{p.subtitle}</span>}
                      {p.collection && <span className="block text-xs text-faint">{p.collection}</span>}
                    </button>
                  ))}
                </div>
              )}
              {q.length > 0 && parts.isError && (
                <div className="mt-1 text-xs text-muted" data-testid="no-stock-search">Can't search your stock without a connection. Add adds it as a free-text line that draws no stock.</div>
              )}
              {q.length > 0 && parts.isSuccess && parts.data.length === 0 && (
                <div className="mt-1 text-xs text-muted" data-testid="no-stock-match">No stocked record in any collection matches. Add adds it as a free-text line that draws no stock.</div>
              )}
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted inline-flex items-center gap-1">Qty <QuantityField unit={picked?.unit ?? null} value={qty} onChange={setQty} label="Quantity" className="w-16 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-2 py-1.5 text-sm" /></span>
          <label className="text-xs text-muted flex min-w-0 max-w-full items-center gap-1">Each <MoneyInput value={price} currency={currency} storage="amount" live onCommit={setPrice} ariaLabel="Price each" className="w-28 text-sm" /></label>
          <div className="flex-1" />
          <button type="submit" disabled={pending || (!picked && !desc.trim())} className="px-3 py-1.5 text-xs rounded bg-cobble-600 text-white disabled:opacity-50">Add</button>
        </div>
        {error && <p role="alert" className="text-xs text-ember-700 dark:text-ember-300">{error}</p>}
      </fieldset>
    </form>
    </div>
  );
}

// Customer combobox: pick a managed customer, leave unlinked, or add one inline.
function CustomerPicker({ api, customerId, customerName, onChange }: { api: SalesApi; customerId: string | null; customerName: string; onChange: (id: string | null, name: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [find, setFind] = useState("");
  const q = useSettled(find.trim());
  const customers = useQuery({ queryKey: ["sales-customers", "pick", q], queryFn: () => api.listCustomers({ q, limit: PAGE }) });
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const onFile = useOnFile(api, newName, creating);
  const create = useMutation({
    mutationFn: (name: string) => api.createCustomer({ name }),
    onSuccess: (c) => { toast.success("Customer added"); void qc.invalidateQueries({ queryKey: ["sales-customers"] }); setCreating(false); setNewName(""); onChange(c.id, c.name); },
    onError: (e) => toast.error(errorSentence(e)),
  });

  if (creating) {
    return (
      <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <input autoFocus aria-label="Customer name" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Customer name" className="flex-1 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm" />
        <button type="button" disabled={!newName.trim() || create.isPending} onClick={() => create.mutate(newName.trim())} className="px-2.5 py-1.5 rounded text-xs bg-cobble-600 text-white disabled:opacity-50">{onFile.length ? "Add as a new customer" : "Add"}</button>
        <button type="button" onClick={() => setCreating(false)} className="px-2.5 py-1.5 rounded text-xs bg-subtle dark:bg-slate-800">Cancel</button>
      </div>
      <OnFile customers={onFile} onUse={(c) => { setCreating(false); setNewName(""); onChange(c.id, c.name); }} />
      </div>
    );
  }
  const shown = customers.data?.items ?? [];
  const more = (customers.data?.total ?? 0) - shown.length;
  return (
    <div className="space-y-1.5">
    {(find || more > 0) && (
      <SearchInput value={find} onChange={setFind} placeholder="find a customer…" aria-label="Find a customer" />
    )}
    <select
      aria-label="Customer"
      value={customerId ?? ""}
      onChange={(e) => {
        const val = e.target.value;
        if (val === "__new__") { setCreating(true); return; }
        if (val === "") { onChange(null, ""); return; }
        const c = customers.data?.items.find((x) => x.id === val);
        onChange(val, c?.name ?? "");
      }}
      className="w-full rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm"
    >
      <option value="">{customerName && !customerId ? `(unlinked: ${customerName})` : "(none)"}</option>
      {customerId && !shown.some((c) => c.id === customerId) && <option value={customerId}>{customerName}</option>}
      {shown.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      {more > 0 && <option disabled value="__more__">{more} more: type above to find one</option>}
      <option value="__new__">+ New customer…</option>
    </select>
    </div>
  );
}

function CustomersModal({ api, initialEditing, onClose }: { api: SalesApi; initialEditing?: string | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [find, setFind] = useState("");
  const q = useSettled(find.trim());
  const customers = usePagedList(["sales-customers", "all", q], (offset) => api.listCustomers({ q, offset, limit: PAGE }));
  const [editing, setEditing] = useState<string | "new" | null>(initialEditing ?? null);
  // The customer an address named, read on its own when the page does not
  // hold it, so a link always opens that customer.
  const listed = customers.items;
  const addressed = useQuery({
    queryKey: ["sales-customer", initialEditing],
    queryFn: () => api.getCustomer(initialEditing!),
    enabled: !!initialEditing && !!customers.data && !listed.some((c) => c.id === initialEditing),
  });
  const shown = addressed.data && !listed.some((c) => c.id === addressed.data!.id) ? [addressed.data, ...listed] : listed;
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["sales-customers"] });
    void qc.invalidateQueries({ queryKey: ["sales-orders"] });
  };
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteCustomer(id),
    onSuccess: () => { toast.success("Customer deleted"); invalidate(); },
    onError: (e) => toast.error(errorSentence(e)),
  });

  return (
    <RecordFormModal open onClose={onClose} title="Customers">
      <div className="space-y-3">
        {customers.isLoading && <div className="text-sm text-muted">Loading…</div>}
        {(q || customers.total > PAGE) && <SearchInput value={find} onChange={setFind} placeholder="search customers…" aria-label="Search customers" />}
        <SameNames api={api} onChanged={invalidate} />
        {customers.data && shown.length === 0 && !q && editing !== "new" && <div className="text-sm text-muted italic">No customers yet. Add the people you sell to.</div>}
        {customers.data && shown.length === 0 && q && <div className="text-sm text-muted italic">No customer matches "{q}".</div>}
        <ul className="space-y-2">
          {shown.map((c) => (
            <li key={c.id}>
              {editing === c.id ? (
                <>
                  <CustomerForm api={api} customer={c} onDone={() => { setEditing(null); invalidate(); }} onCancel={() => setEditing(null)} />
                  {/* A customer opened is that customer's own page: its
                      History, Links and Tags come with it (#5954). */}
                  <CustomerRelationship api={api} customerId={c.id} />
                  <ContributedDetailPanels target="sales:customer" ctx={{ slug: api.workspace, entityId: c.id, entityTitle: c.name }} />
                </>
              ) : (
                <div className="flex items-center gap-3 rounded-lg border border-line dark:border-slate-700 p-3">
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-content dark:text-mortar-100 truncate">{c.name}</div>
                    <div className="text-xs text-muted">{c.order_count} order{c.order_count === 1 ? "" : "s"}{c.email ? ` · ${c.email}` : ""}</div>
                  </div>
                  <button type="button" onClick={() => setEditing(c.id)} className="text-xs text-muted hover:text-accent shrink-0">Edit</button>
                  <button disabled={remove.isPending}
                    title="Delete customer"
                    type="button"
                    onClick={async () => { if (await confirm({ title: `Delete "${c.name}"?`, message: "Orders for this customer keep their name but lose the link.", confirmLabel: "Delete", destructive: true })) remove.mutate(c.id); }}
                    className="text-slate-300 hover:text-red-500 shrink-0" aria-label="Delete customer"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
        <ShowMore shown={customers.items.length} total={customers.total} more={() => void customers.fetchNextPage()} loading={customers.isFetchingNextPage} noun="customers" />
        {editing === "new" ? (
          <CustomerForm api={api} onDone={() => { setEditing(null); invalidate(); }} onCancel={() => setEditing(null)} />
        ) : (
          <button type="button" onClick={() => setEditing("new")} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs rounded bg-cobble-600 text-white"><Plus size={14} /> Add customer</button>
        )}
      </div>
    </RecordFormModal>
  );
}

function CustomerForm({ api, customer: shown, onDone, onCancel }: { api: SalesApi; customer?: CustomerSummary; onDone: () => void; onCancel: () => void }) {
  const customer = useRecordAsOpened(shown);
  const toast = useToast();
  const qc = useQueryClient();
  const [name, setName] = useState(customer?.name ?? "");
  const [email, setEmail] = useState(customer?.email ?? "");
  const [phone, setPhone] = useState(customer?.phone ?? "");
  const [address, setAddress] = useState(customer?.address ?? "");
  const save = useMutation({
    mutationFn: () => {
      const body = { name: name.trim(), email: email.trim() || null, phone: phone.trim() || null, address: address.trim() || null };
      return customer ? api.updateCustomer(customer.id, editOf(customer, body)) : api.createCustomer(body);
    },
    onSuccess: () => { toast.success(customer ? "Customer updated" : "Customer added"); onDone(); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  const onFile = useOnFile(api, name, !customer);
  // A field a bundle or a person adds to customers saves on its own, as it is
  // edited, like every other sheet's; the form's Save is for the fields above.
  const [fields, setFields] = useState<Record<string, unknown>>(customer?.metadata ?? {});
  const setField = useMutation({
    mutationFn: (m: { name: string; value: unknown }) => api.updateCustomer(customer!.id, editOf({ metadata: fields }, { metadata: { [m.name]: m.value } })),
    onSuccess: (c) => { setFields(c.metadata ?? {}); void qc.invalidateQueries({ queryKey: ["sales-customers"] }); },
    onError: (e) => toast.error(errorSentence(e)),
  });
  return (
    <form className="rounded-lg border border-line dark:border-slate-700 p-3 space-y-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) save.mutate(); }}>
      <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Name *" className="w-full min-w-0 min-h-11 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm" />
      <OnFile customers={onFile} />
      <FieldPack items={[
        {
          need: fieldNeed("email", { control: "text", label: "Email", valueLength: email.length }),
          node: (
            <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Email" className="w-full min-w-0 min-h-11 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm" />
          ),
        },
        {
          need: fieldNeed("phone", { control: "text", label: "Phone", valueLength: phone.length }),
          node: (
            <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Phone" className="w-full min-w-0 min-h-11 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm" />
          ),
        },
      ]} />
      <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Address" className="w-full min-w-0 min-h-11 rounded border border-line dark:border-slate-600 bg-surface dark:bg-slate-900 px-3 py-2 text-sm" />
      {customer && (
        <CustomFieldsPanel entityKind="sales:customer" entityId={customer.id} values={fields} onCommit={(name, value) => setField.mutate({ name, value })} />
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onCancel} className="min-h-11 min-w-11 px-2.5 py-1.5 rounded text-xs bg-subtle dark:bg-slate-800">Cancel</button>
        <button type="submit" disabled={!name.trim() || save.isPending} className="min-h-11 min-w-11 px-2.5 py-1.5 rounded text-xs bg-cobble-600 text-white disabled:opacity-50">{customer ? "Save" : onFile.length ? "Add as a new customer" : "Add"}</button>
      </div>
    </form>
  );
}

export default SalesUI;
