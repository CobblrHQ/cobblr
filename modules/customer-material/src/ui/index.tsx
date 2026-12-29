// customer-material UI, mounted at /customer-material: what each customer has
// here, the receipts, and one receipt's own window.

import { useState } from "react";
import { NavLink } from "react-router-dom";
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { PackageOpen, Plus } from "lucide-react";
import { CollectionHeader, headerButton, SearchInput, usePageTitle, useRecordInPath, errorSentence } from "@cobblr/platform-web";
import { CustomerMaterialApi, type FloorLine, type ReceiptRow } from "./api.js";
import { ReceiveModal } from "./receive.js";
import { ReceiptModal } from "./receipt.js";

export const navItems = [{ label: "Customer material", path: "/customer-material", icon: PackageOpen }];

const PAGE = 50;

export function CustomerMaterialUI({ orgSlug, getToken }: { orgSlug: string; getToken: () => string | null }) {
  usePageTitle("Customer material");
  const api = new CustomerMaterialApi(orgSlug, getToken);
  const qc = useQueryClient();
  const [open, setOpen] = useRecordInPath("customer-material", { reserved: ["receipts"] });
  const receipts = /\/customer-material\/receipts(\/|$)/.test(window.location.pathname);
  const [receiving, setReceiving] = useState(false);
  const [find, setFind] = useState("");
  const [here, setHere] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["customer-material", orgSlug] });
  const tab = ({ isActive }: { isActive: boolean }) => `py-1 ${isActive ? "font-semibold text-content" : "text-muted hover:text-content"}`;

  return (
    <div className="space-y-4 max-w-4xl">
      <CollectionHeader
        title="customer material"
        kind="customer-material:receipt"
        nav={<>
          <NavLink end to="/customer-material" className={tab}>On the floor</NavLink>
          <NavLink to="/customer-material/receipts" className={tab}>Receipts</NavLink>
        </>}
        filters={receipts ? (
          <label className="inline-flex min-h-9 items-center gap-2 text-sm text-content">
            <input type="checkbox" checked={here} onChange={(e) => setHere(e.target.checked)} /> Only what is still here
          </label>
        ) : undefined}
        // vocab-lint-ok: the customer's own part number on a receipt, not this workspace's noun for its stock
        search={receipts ? <SearchInput value={find} onChange={setFind} placeholder="customer, PO, part number…" aria-label="Find a receipt" /> : undefined}
        actions={<button type="button" className={headerButton("primary")} onClick={() => setReceiving(true)}><Plus size={14} /> Receive parts</button>}
      />
      {receipts ? <Receipts api={api} orgSlug={orgSlug} q={find.trim()} here={here} onOpen={setOpen} /> : <OnTheFloor api={api} orgSlug={orgSlug} onOpen={setOpen} />}
      {receiving && <ReceiveModal api={api} orgSlug={orgSlug} onClose={() => setReceiving(false)} onReceived={(id) => { setReceiving(false); refresh(); setOpen(id); }} />}
      {open && <ReceiptModal api={api} orgSlug={orgSlug} id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function OnTheFloor({ api, orgSlug, onOpen }: { api: CustomerMaterialApi; orgSlug: string; onOpen: (id: string) => void }) {
  const floor = useQuery({ queryKey: ["customer-material", orgSlug, "floor"], queryFn: () => api.floor() });
  if (floor.isLoading) return <p className="text-sm text-muted">Loading…</p>;
  if (floor.error) return <p role="alert" className="text-sm text-content">{errorSentence(floor.error)}</p>;
  if (!floor.data?.customers.length) return <p className="text-sm text-muted">No customer's parts are here. Receive some and they are counted here until every piece is sent back or accounted for.</p>;
  return (
    <div className="space-y-5">
      {floor.data.customers.map((c) => (
        <section key={c.customer} aria-label={c.customer} data-testid="floor-customer">
          <h2 className="flex items-baseline justify-between gap-3 text-base font-semibold text-content">
            <span className="min-w-0 break-words">{c.customer}</span>
            <span className="shrink-0 text-sm tabular-nums text-muted">{c.pieces.toLocaleString()} here</span>
          </h2>
          <ul className="mt-1 divide-y divide-line border-y border-line">
            {c.lines.map((l) => <li key={l.line_id}><FloorRow l={l} onOpen={() => onOpen(l.receipt_id)} /></li>)}
          </ul>
        </section>
      ))}
    </div>
  );
}

function FloorRow({ l, onOpen }: { l: FloorLine; onOpen: () => void }) {
  const where = [l.operation ? `At ${l.operation}` : null, l.job?.title, l.place].filter(Boolean).join(" · ");
  return (
    <button type="button" onClick={onOpen} className="flex min-h-11 w-full items-start justify-between gap-3 py-2 text-left hover:bg-subtle">
      <span className="min-w-0">
        <span className="block break-words text-sm text-content">{[l.part_number, l.description].filter(Boolean).join(" ")}</span>
        <span className="block break-words text-xs text-muted">{where || "Not started"}</span>
        <span className="block text-xs text-muted">{[l.receipt_number, l.customer_po ? `PO ${l.customer_po}` : null].filter(Boolean).join(" · ")}</span>
      </span>
      <span className="shrink-0 text-right text-sm tabular-nums text-content">
        {l.here.toLocaleString()}
        {l.ready > 0 && <span className="block text-xs text-muted">{l.ready.toLocaleString()} ready to go back</span>}
      </span>
    </button>
  );
}

function Receipts({ api, orgSlug, q, here, onOpen }: { api: CustomerMaterialApi; orgSlug: string; q: string; here: boolean; onOpen: (id: string) => void }) {
  const list = useInfiniteQuery({
    queryKey: ["customer-material", orgSlug, "receipts", q, here],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => api.receipts({ q, ...(here ? { here: true } : {}), offset: pageParam, limit: PAGE }),
    getNextPageParam: (last, all) => (last.complete ? undefined : all.reduce((n, p) => n + p.items.length, 0)),
    placeholderData: keepPreviousData,
  });
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const total = list.data?.pages[0]?.total ?? 0;
  if (list.isLoading) return <p className="text-sm text-muted">Loading…</p>;
  if (list.error) return <p role="alert" className="text-sm text-content">{errorSentence(list.error)}</p>;
  if (!rows.length) return <p className="text-sm text-muted">{q || here ? "No receipt matches." : "Nothing received yet."}</p>;
  return (
    <div>
      <ul className="divide-y divide-line border-y border-line">{rows.map((r) => <li key={r.id}><ReceiptRowButton r={r} onOpen={() => onOpen(r.id)} /></li>)}</ul>
      <div className="mt-2 flex items-center justify-between text-xs text-muted">
        <span>{rows.length} of {total}</span>
        {list.hasNextPage && <button type="button" className="min-h-9 rounded border border-line px-3 text-content" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Show more</button>}
      </div>
    </div>
  );
}

function ReceiptRowButton({ r, onOpen }: { r: ReceiptRow; onOpen: () => void }) {
  const here = Number(r.qty_here);
  const lost = Number(r.qty_lost);
  return (
    <button type="button" onClick={onOpen} className="flex min-h-11 w-full items-start justify-between gap-3 py-2 text-left hover:bg-subtle">
      <span className="min-w-0">
        <span className="block break-words text-sm text-content">{r.customer_name}</span>
        <span className="block text-xs text-muted">{[r.receipt_number, r.customer_po ? `PO ${r.customer_po}` : null, r.received_on].filter(Boolean).join(" · ")}</span>
      </span>
      <span className="shrink-0 text-right text-sm tabular-nums text-content">
        {here > 0 ? `${here.toLocaleString()} here` : "All accounted for"}
        <span className="block text-xs text-muted">{Number(r.qty_received).toLocaleString()} came in{lost > 0 ? `, ${lost.toLocaleString()} lost` : ""}</span>
      </span>
    </button>
  );
}
