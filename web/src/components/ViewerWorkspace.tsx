import { Suspense } from "react";
import { StickyBottomBar, usePageTitle, formatQuantity, PhoneRecordList } from "@cobblr/platform-web";
import { useQuery } from "@tanstack/react-query";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { VIEWER_PAGES, VIEWER_SHELL, viewerPageAt } from "@cobblr/platform-contract/viewer-pages";
import { viewerMayRequest } from "@cobblr/platform-contract/viewer-reads";
import { ApiError, request } from "../lib/api/client";
import { dayLabel } from "@cobblr/platform-contract/day";
import { UserMenu } from "./UserMenu";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";
import { SourceBlock } from "./AppSourceBlocks";
import { AppPlayerPage } from "../pages/AppPlayerPage";
import { MAIN_ID, RouteAnnouncer, SkipToContent } from "./a11y/shell-landmarks";
import { BrandHomeLink } from "./BrandHomeLink";
import { CobblestoneMark } from "../CobblestoneMark";

const defaultVisibility = { viewer_money: false, viewer_personal: false };
const labels: Record<string, string> = {
  currency: "Currency", paid_at: "Paid on", account_name: "Account", built_by: "Built by", logged_by: "Logged by",
  line1: "Address line 1", line2: "Address line 2", street: "Street", city: "City", region: "Region", postal_code: "Postal code", country: "Country",
  net_total: "Net total", refunded: "Refunded", refund_due: "Refund due", owed: "Owed", kept: "Kept",
  total_cost: "Total cost", shipping_cost: "Shipping cost", line_amount: "Line amount", paid: "Paid", total_price: "Total price", total_revenue: "Revenue", total_spend: "Spend",
  name: "Name", title: "Title", label: "Name", build_name: "Build",
  qty: "Quantity", quantity: "Quantity", available: "Available", on_hand: "On hand",
  remaining: "Remaining", unit: "Unit", status: "Status", state: "State", priority: "Priority",
  due_date: "Due", day: "Day", incoming: "Incoming", issue: "Material status",
  runs_out_on: "Runs out on", job_name: "Job", resource_label: "Work area",
  projected_start: "Estimated start", projected_finish: "Estimated finish", late: "Late",
  progress: "Progress", total_minutes: "Estimated minutes", late_count: "Late jobs",
  unit_price: "Unit price", unit_cost: "Unit cost", subtotal: "Subtotal", tax: "Tax", shipping_address: "Shipping address", address: "Address", customer_name: "Customer",
  total: "Total", price: "Price", cost: "Cost", email: "Email", phone: "Phone",
  display_name: "Name", assigned_to: "Assigned to",
  deliveries_known: "Deliveries known", undated_jobs: "Jobs without dates",
  first_job: "First job", version: "Version",
};
const groups = new Set(["address", "shipping_address", "items", "item", "data", "lanes", "connections", "devices", "summary", "pages", "blocks", "children", "build", "output", "components", "operations", "first_job", "incoming"]);
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function shown(key: string, value: unknown): string {
  if (typeof value === "number") return formatQuantity(value, null, []);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string" && /(?:_date|_on|_at|^day$|projected_)/.test(key) && /^\d{4}-\d\d-\d\d/.test(value)) return dayLabel(value.slice(0, 10));
  const text = String(value);
  // An amount arrives as text with every decimal place its column holds; a name or a number like "1.50" stays as written.
  if (/qty|quantity|available|on_hand|hours|minutes|count|amount|cost|price/.test(key) && /^-?\d+\.\d*0$/.test(text)) return formatQuantity(Number(text), null, []);
  return key === "status" || key === "state" ? text.replace(/_/g, " ").replace(/^./, c => c.toUpperCase()) : text;
}
function ShopRead({ value, recordPath }: { value: unknown; recordPath?: string }) {
  const navigate = useNavigate();
  const { search } = useLocation();
  if (Array.isArray(value) && !value.length) return <p className="text-muted">Nothing to show here yet.</p>;
  if (Array.isArray(value) && value.length && value.every(v => object(v))) {
    const rows = value as Record<string, unknown>[];
    const columns = Object.keys(labels).filter(key => rows.some(row => ["string", "number", "boolean"].includes(typeof row[key])));
    return <><div className="hidden md:block overflow-x-auto"><table className="w-full text-sm"><thead><tr>{columns.map(key => <th key={key} className="text-left p-2">{labels[key]}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={String(row.id ?? index)} className="border-t border-line">{columns.map(key => <td key={key} className="p-2">{key === "name" && recordPath && typeof (recordPath === "/apps" ? row.slug : row.id) === "string" ? <Link className="text-accent underline" to={`${recordPath}/${encodeURIComponent(String(recordPath === "/apps" ? row.slug : row.id))}${search}`}>{shown(key, row[key])}</Link> : row[key] == null ? "" : shown(key, row[key])}</td>)}</tr>)}</tbody></table></div><div className="md:hidden"><PhoneRecordList label="Shop records" maxFields={columns.length} rows={rows.map((row, index) => ({ id: String(recordPath === "/apps" ? row.slug : row.id ?? index), name: String(row.name ?? row.title ?? row.build_name ?? row.label ?? "Record"), state: row.status == null ? null : shown("status", row.status), fields: columns.filter(key => key !== "name" && key !== "status").map(key => ({ label: labels[key]!, value: row[key] == null ? null : shown(key, row[key]) })) }))} onOpen={id => { if (recordPath) navigate(`${recordPath}/${encodeURIComponent(id)}${search}`); }} /></div></>;
  }
  if (Array.isArray(value)) return <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{value.map((row: unknown, index: number) => <ShopRead key={String(object(row)?.id ?? index)} value={row} recordPath={recordPath} />)}</div>;
  const row = object(value);
  if (!row) return null;
  const fields = Object.entries(row).filter(([key, field]) => labels[key] && field !== null && field !== "" && ["string", "number", "boolean"].includes(typeof field));
  const children = Object.entries(row).filter(([key, field]) => groups.has(key) && field !== null && typeof field === "object");
  if (!fields.length && !children.length) return <p className="text-muted">Nothing to show here yet.</p>;
  const recordId = recordPath === "/apps" ? row.slug : row.id;
  const title = row.name ?? row.title ?? row.label ?? row.build_name;
  return <article className="min-w-0 rounded-lg border border-line p-3 space-y-3">
    {recordPath && typeof recordId === "string" && typeof title === "string" && <Link className="text-accent underline" to={`${recordPath}/${encodeURIComponent(String(recordId))}${search}`}>{title}</Link>}
    <dl className="space-y-2">{fields.map(([key, field]) => <div key={key} className="flex flex-wrap gap-x-3"><dt className="text-muted">{labels[key]}</dt><dd className="break-words min-w-0">{shown(key, field)}</dd></div>)}</dl>
    {children.map(([key, field]) => <ShopRead key={key} value={field} recordPath={recordPath} />)}
  </article>;
}

export function ViewerWorkspace({ activeSlug }: { activeSlug: string }) {
  const { pathname, search } = useLocation();
  const capabilities = useQuery({ queryKey: ["viewer-visibility", activeSlug], queryFn: () => request<typeof defaultVisibility>("GET", `/orgs/${activeSlug}/me/capabilities`), refetchInterval: 30_000, retry: false });
  const visibility = capabilities.data ?? defaultVisibility;
  const modules = useQuery({ queryKey: ["viewer-modules", activeSlug], queryFn: () => request<{ items: Array<{ name: string; enabled: boolean; displayName: string }> }>("GET", `/orgs/${activeSlug}/modules`), refetchInterval: 30_000, retry: false });
  const on = (read: string) => !read.startsWith("/modules/") || modules.data?.items.some(module => module.name === read.split("/")[2] && module.enabled) === true;
  const instances = useQuery({ queryKey: ["viewer-instances", activeSlug], queryFn: () => request<{ items: Array<{ module_name: string; instance_name: string; title: string; is_default: boolean }> }>("GET", `/orgs/${activeSlug}/instances`), retry: false, refetchInterval: 30_000 });
  const instance = new URLSearchParams(search).get("instance");
  const pages = VIEWER_PAGES.filter(page => page.path === "/" || (on(page.read) && viewerMayRequest("GET", page.read, {}, visibility))).map(page => page.path === "/inventory" ? { ...page, title: instances.data?.items.find(item => item.module_name === page.read.split("/")[2] && item.is_default)?.title ?? page.title } : page);
  const match = viewerPageAt(pathname);
  const account = pathname === "/me" || pathname.startsWith("/me/");
  const fallback = pathname === "/" && modules.isSuccess && !on(match?.read ?? "") ? pages.find(page => page.path !== "/") : undefined;
  const read = fallback?.read ?? match?.read;
  const cursor = new URLSearchParams(search).get("cursor");
  const query: Record<string, string> = {};
  if (cursor) query.cursor = cursor;
  if (instance) query.instance = instance;
  const offset = new URLSearchParams(search).get("offset");
  if (offset && /^\d+$/.test(offset)) query.offset = offset;
  const parameters = new URLSearchParams(query).toString();
  const requestPath = `${read}${parameters ? `?${parameters}` : ""}`;
  const allowed = !!read && viewerMayRequest("GET", read, query, visibility);
  const source = (fallback ? fallback.source : match?.page.source) ?? null;
  const app = match?.page.path === "/apps" && match.record;
  const result = useQuery({
    queryKey: ["viewer-page", activeSlug, requestPath, visibility],
    queryFn: () => request<unknown>("GET", `/orgs/${activeSlug}${requestPath}`),
    enabled: allowed && on(read!) && !source && !app, retry: false, refetchInterval: 30_000,
  });
  const moduleName = modules.data?.items.find(module => module.name === read?.split("/")[2])?.displayName;
  const title = instances.data?.items.find(item => item.module_name === read?.split("/")[2] && (instance ? item.instance_name === instance : item.is_default && match?.page.path === "/inventory"))?.title ?? (match?.page.path === "/inventory" ? modules.data?.items.find(module => module.name === "inventory")?.displayName ?? match.page.title : match?.page.title);
  usePageTitle(title ?? "Shop viewer");
  const denied = result.error instanceof ApiError && [401, 403].includes(result.error.status);
  const data = denied ? undefined : result.data;
  const next = object(data)?.next_cursor;
  const pageItems = object(data)?.items;
  const moreOffset = object(data)?.complete === false && Array.isArray(pageItems) && pageItems.length > 0
    ? String(Number(query.offset ?? 0) + pageItems.length) : null;
  return <div className="min-h-screen bg-surface text-content pl-[var(--inset-left)] pr-[var(--inset-right)] pt-[var(--inset-top)]">
    <SkipToContent /><RouteAnnouncer />
    <header className="border-b border-line p-3 flex flex-wrap items-center justify-between gap-2"><BrandHomeLink className="inline-flex items-center gap-2"><CobblestoneMark size={24} />Shop overview</BrandHomeLink><WorkspaceSwitcher /><UserMenu themed={false} /></header>
    <div className="md:flex">
      <nav aria-label="Workspace" className="hidden p-3 md:block md:w-56 md:shrink-0">
          <div className="flex flex-wrap gap-2 md:flex-col">{instances.data?.items.filter(item => !item.is_default).map(item => {
            const page = pages.find(candidate => candidate.read.split("/")[2] === item.module_name && candidate.records);
            return page ? <NavLink key={`${item.module_name}:${item.instance_name}`} to={`${page.path}?instance=${encodeURIComponent(item.instance_name)}`} className="rounded px-3 py-2 text-accent">{item.title}</NavLink> : null;
          })}{pages.map(page => <NavLink end key={page.path} to={page.path} className="rounded px-3 py-2 text-accent hover:bg-subtle">{page.title}</NavLink>)}</div>
      </nav>
      <main id={MAIN_ID} tabIndex={-1} aria-busy={result.isLoading} className="min-w-0 flex-1 p-4 space-y-4">
        {account ? <Suspense fallback={<p role="status">Loading…</p>}><Outlet /></Suspense> : !allowed ? <><p>This account can only look round the shop.</p><Link to="/" className="text-accent underline">Back to Shop overview</Link></> : <>
          <h1 className="text-xl font-semibold">{title}</h1>
          {pathname === "/" && <p>You can look round the shop. This account cannot change anything.</p>}
          {modules.isLoading && <p role="status">Loading shop pages…</p>}
          {modules.isError && <p role="status">Could not refresh shop pages.</p>}
          {(instances.isError || capabilities.isError) && <p role="status">Could not refresh shop settings.</p>}
          {modules.isSuccess && pathname !== "/" && !on(read!) && <p>{moduleName ?? match!.page.title} is not on in this workspace.</p>}
          {pathname === "/" && modules.isSuccess && !on(read!) && <p>{pages.length > 1 ? "Choose a shop page from the menu." : "There is nothing readable in this workspace yet."}</p>}
          {allowed && on(read!) && source && <SourceBlock slug={activeSlug} source={source} />}
          {allowed && on(read!) && app && <AppPlayerPage viewerSlug={activeSlug} viewerAppSlug={decodeURIComponent(pathname.split("/").pop()!)} />}
          {fallback && <h2>{fallback.title}</h2>}
          {result.isLoading && <p role="status">Loading the shop…</p>}
          {result.error && <p role="status">{data !== undefined ? "Could not refresh. Showing the last answer." : result.error instanceof Error ? result.error.message : "This part of the shop could not be loaded."}</p>}
          {allowed && on(read!) && data !== undefined && <>
            {visibility.viewer_money && <p>Money details are shared by the owner.</p>}
            {visibility.viewer_personal && <p>Personal details are shared by the owner.</p>}
            {match!.page.path.includes("schedule") || match!.page.path === "/builds/planned" ? (Array.isArray(object(data)?.lanes) ? (object(data)!.lanes as Array<Record<string, unknown>>).map((lane, index) => <section key={index}><h2>{String(lane.resource_label ?? "Work area")}</h2><ShopRead value={lane.items} /></section>) : <ShopRead value={data} />) : <ShopRead value={data} recordPath={fallback?.records ? fallback.path : match!.page.records && !match!.record ? match!.page.path : undefined} />}
          </>}
          {moreOffset && !(typeof next === "string" && next) && <><p>Showing a page of records.</p><Link className="text-accent underline" to={`${pathname}?${new URLSearchParams({ ...query, offset: moreOffset })}`}>Next page</Link></>}
          {typeof next === "string" && next && <Link className="text-accent underline" to={`${pathname}?${new URLSearchParams({ ...query, cursor: next })}`}>Next page</Link>}
        </>}
      </main>
    </div>
    <StickyBottomBar className="border-t border-line bg-surface px-3 pt-3 pb-[max(0.75rem,var(--inset-bottom))] md:hidden">
    <nav aria-label="Phone workspace">
      <div className="flex flex-wrap items-center gap-3">{VIEWER_SHELL.phoneBar.map(path => {
        const page = pages.find(candidate => candidate.path === path);
        if (!page) return null;
        return <NavLink end key={page.path} to={page.path} className="px-2 py-2 text-accent">{page.title}</NavLink>;
      })}
        <details><summary className="cursor-pointer px-2 py-2">Shop pages</summary>
          <div className="max-h-[60dvh] overflow-y-auto overscroll-contain flex flex-col gap-2">{instances.data?.items.filter(item => !item.is_default).map(item => {
            const page = pages.find(candidate => candidate.read.split("/")[2] === item.module_name && candidate.records);
            return page ? <NavLink key={`${item.module_name}:${item.instance_name}`} to={`${page.path}?instance=${encodeURIComponent(item.instance_name)}`} className="px-3 py-2 text-accent">{item.title}</NavLink> : null;
          })}{pages.map(page => <NavLink end key={page.path} to={page.path} className="px-3 py-2 text-accent">{page.title}</NavLink>)}</div>
        </details>
      </div>
    </nav>
    </StickyBottomBar>
  </div>;
}
