// The Tier A blocks that show a declared app source: the printer farm, print
// history, the activity feed and what needs the owner. A `source` block names
// its source (`digifab:floor`); the sources list says which renderer draws it,
// so a module that declares a source with a known renderer needs no change here.
//
// Every read is the viewer's own. A viewer who may not read a source is told
// so in words, never shown an empty block; a module that is off says that.

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BUILTIN_UNITS } from "@cobblr/platform-contract/unit-figure";
import { dayLabel } from "@cobblr/platform-contract/day";
import { relativeTime, formatQuantity } from "@cobblr/platform-web";
import { viewerMayReadSource } from "@cobblr/platform-contract/viewer-reads";
import { useCapabilitiesFor } from "../lib/can";
import { bindAppSource } from "@cobblr/platform-contract/app-sources";
import { api, ApiError, getToken, type AppTheme } from "../lib/api";
import { cardStyle, mutedStyle, textStyle, accentStyle } from "../lib/appTheme";
import {
  shapeSource, sourceRefusal,
  type ActivityRead, type AppSourceListing, type AttentionRead, type FloorPrinter, type FloorRead, type HistoryRead, type SourceRefusal,
} from "../lib/app-sources";
import { PRINTER_PICTURE_REASONS, readPictureAnswer } from "../lib/printer-picture";

const CARD = "rounded-xl border border-line dark:border-slate-700 bg-surface dark:bg-slate-900";
const REFRESH_MS = 15_000;
/** Past this a picture says when it was taken. */
const OLD_PICTURE_MS = 120_000;

type Options = Record<string, string | number | boolean> | undefined;

/** One declared source, read as the viewer: its shaped answer, or the sentence that says why not. */
export function useAppSource<T>(slug: string, sourceName: string, options: Options, live = false) {
  const caps = useCapabilitiesFor(slug);
  const viewer = caps?.role === "viewer";
  const listing = useQuery({ queryKey: ["app-sources", slug], queryFn: () => api.listAppSources(slug), enabled: !!slug, staleTime: 60_000 });
  const source = listing.data?.items.find((s) => s.source === sourceName) ?? null;
  const args = options ?? {};
  const bound = source ? bindAppSource(source, args) : null;
  const permitted = bound?.ok && source?.enabled && (!viewer || viewerMayReadSource(source ?? undefined, args));
  const target = permitted && bound?.ok ? `${bound.path}${bound.query}` : null;
  const read = useQuery({
    queryKey: ["app-source", slug, sourceName, target, JSON.stringify(args)],
    queryFn: async (): Promise<T> => shapeSource(source!.block?.renderer, await api.readAppSource(slug, target!), args) as T,
    enabled: !!target,
    refetchInterval: viewer ? 30_000 : live ? REFRESH_MS : false,
    retry: false,
  });
  const denied = read.error instanceof ApiError && [401, 403].includes(read.error.status);
  let refusal: SourceRefusal | null = null;
  const label = source?.label ?? sourceName;
  if (listing.isError && !listing.data) refusal = { kind: "unavailable", message: "The list of what an app can show could not be read just now." };
  else if (listing.isSuccess && !source) refusal = { kind: "unavailable", message: `This block shows "${sourceName}", which this workspace does not offer.` };
  else if (bound && !bound.ok) refusal = { kind: "unavailable", message: `This block needs ${bound.error}.` };
  else if (viewer && source && !permitted) refusal = { kind: "unavailable", message: "This block is not available to a shop viewer." };
  else if (read.isError && (!read.data || denied)) {
    const e = read.error;
    refusal = e instanceof ApiError ? sourceRefusal(label, e.status, { error: { code: e.code, message: e.message } }) : sourceRefusal(label, 0, null);
  } else if (source && !source.enabled) refusal = { kind: "not-on", message: `${label} is not turned on in this workspace.` };
  return { source, listing: listing.data?.items ?? [], data: denied ? undefined : read.data as T | undefined, loading: listing.isLoading || read.isLoading, refreshError: ((read.isError && !!read.data) || (listing.isError && !!listing.data)) && !denied, refusal };
}

function Refused({ refusal, theme }: { refusal: SourceRefusal; theme?: AppTheme | null }) {
  return (
    <div role="status" data-testid="source-refused" data-kind={refusal.kind} className={`${CARD} p-4 text-sm`} style={{ ...cardStyle(theme), ...mutedStyle(theme) }}>
      {refusal.message}
    </div>
  );
}

function Frame({ title, theme, children }: { title?: string; theme?: AppTheme | null; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      {title && <h2 className="text-sm font-semibold text-content dark:text-mortar-200" style={textStyle(theme)}>{title}</h2>}
      {children}
    </section>
  );
}

/** What a source block draws: a printer farm, history, a feed or a needs-you list, by the renderer the source names. */
export function SourceBlock({ slug, source, title, options, theme }: { slug: string; source: string; title?: string; options?: Options; theme?: AppTheme | null }) {
  const listing = useQuery({ queryKey: ["app-sources", slug], queryFn: () => api.listAppSources(slug), enabled: !!slug, staleTime: 60_000 });
  const caps = useCapabilitiesFor(slug);
  const viewer = caps?.role === "viewer";
  const declared = listing.data?.items.find(s => s.source === source);
  if (viewer && listing.isSuccess && !viewerMayReadSource(declared, options)) return <p>This block is not available to a shop viewer.</p>;
  const renderer = listing.data?.items.find((s) => s.source === source)?.block?.renderer;
  const heading = title ?? listing.data?.items.find((s) => s.source === source)?.block?.label;
  switch (renderer) {
    case "material-outlook": return <MaterialOutlookBlock slug={slug} source={source} title={heading} options={options} theme={theme} />;
    case "farm": return <FarmBlock slug={slug} source={source} title={heading} options={options} theme={theme} />;
    case "history": return <HistoryBlock slug={slug} source={source} title={heading} options={options} theme={theme} />;
    case "activity": return <ActivityBlock slug={slug} source={source} title={heading} options={options} theme={theme} />;
    case "attention": return <AttentionBlock slug={slug} source={source} title={heading} options={options} theme={theme} />;
    default:
      if (listing.isLoading) return <div className="text-xs text-faint italic">Loading…</div>;
      return <Refused refusal={{ kind: "unavailable", message: listing.isSuccess ? `This workspace cannot show "${source}" in an app.` : "The list of what an app can show could not be read just now." }} theme={theme} />;
  }
}

type BlockProps = { slug: string; source: string; title?: string; options?: Options; theme?: AppTheme | null };

// ── The printer farm ─────────────────────────────────────────────────────────

const STATE_WORDS: Record<FloorPrinter["state"], string> = {
  printing: "Printing", paused: "Paused", idle: "Idle", complete: "Finished", offline: "Offline", error: "Error", unknown: "Unknown",
};
const STATE_DOT: Record<FloorPrinter["state"], string> = {
  printing: "bg-cobble-500", paused: "bg-amber-500", idle: "bg-emerald-500", complete: "bg-sky-500", offline: "bg-slate-400", error: "bg-ember-500", unknown: "bg-slate-400",
};
const BED_WORDS: Record<FloorPrinter["bed_state"], string> = { clear: "Bed clear", not_clear: "Bed not clear", unknown: "Bed unknown" };

const deg = (t: { actual: number; target: number | null } | null) => (t ? `${Math.round(t.actual)}${t.target ? ` / ${Math.round(t.target)}` : ""}°` : null);

function CameraPicture({ slug, printer, pictures }: { slug: string; printer: FloorPrinter; pictures: AppSourceListing | undefined }) {
  const [state, setState] = useState<{ url: string | null; said: string | null; takenAt: number | null }>({ url: null, said: null, takenAt: null });
  const bound = pictures ? bindAppSource(pictures, { connection_id: printer.connection_id, device_id: printer.device_id }) : null;
  const path = bound && bound.ok ? bound.path : null;
  useEffect(() => {
    if (!path) return;
    let alive = true;
    let current: string | null = null;
    const load = async () => {
      if (document.hidden) return;
      try {
        const token = getToken();
        const res = await fetch(`/api/v1/orgs/${slug}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, cache: "no-store" });
        if (!alive) return;
        if (!res.ok) {
          setState((s) => ({ ...s, said: res.status === 401 || res.status === 403 ? "Your role cannot see camera pictures." : "No picture right now." }));
          return;
        }
        const got = await readPictureAnswer(res);
        if (!alive) return;
        if (!got.blob) {
          setState((s) => ({ ...s, said: PRINTER_PICTURE_REASONS[got.reason] }));
          return;
        }
        const next = URL.createObjectURL(got.blob);
        if (!alive) { URL.revokeObjectURL(next); return; }
        if (current) URL.revokeObjectURL(current);
        current = next;
        setState({ url: next, said: null, takenAt: got.age_sec === null ? null : Date.now() - got.age_sec * 1000 });
      } catch {
        if (alive) setState((s) => ({ ...s, said: "No picture right now." }));
      }
    };
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => { alive = false; clearInterval(timer); if (current) URL.revokeObjectURL(current); };
  }, [slug, path]);
  if (!path) return null;
  if (state.url) {
    const old = state.takenAt !== null && Date.now() - state.takenAt >= OLD_PICTURE_MS;
    return (
      <figure className="relative">
        <img src={state.url} alt={`${printer.name} camera${old ? `, ${relativeTime(new Date(state.takenAt!))}` : ""}`} className="w-full rounded-md object-cover aspect-video bg-subtle" />
        {old && <figcaption data-testid="picture-age" className="absolute bottom-1 left-1 rounded bg-black/70 px-1.5 py-0.5 text-[11px] text-white">Taken {relativeTime(new Date(state.takenAt!))}</figcaption>}
      </figure>
    );
  }
  return <div className="w-full rounded-md aspect-video bg-subtle flex items-center justify-center text-[11px] text-faint italic px-2 text-center">{state.said ?? "Loading the picture…"}</div>;
}

function PrinterCard({ slug, p, pictures, theme }: { slug: string; p: FloorPrinter; pictures: AppSourceListing | undefined; theme?: AppTheme | null }) {
  const temps = [p.nozzle && `Nozzle ${deg(p.nozzle)}`, p.bed && `Bed ${deg(p.bed)}`, p.chamber && `Chamber ${deg(p.chamber)}`].filter(Boolean);
  return (
    <article data-testid="printer-card" data-state={p.state} className={`${CARD} p-3 space-y-2`} style={cardStyle(theme)}>
      <header className="flex items-center gap-2">
        <span aria-hidden className={`inline-block h-2.5 w-2.5 rounded-full ${STATE_DOT[p.state]}`} />
        <h3 className="text-sm font-semibold truncate flex-1 text-content dark:text-mortar-100" style={textStyle(theme)}>{p.name}</h3>
        <span className="text-[11px] uppercase tracking-wide text-faint" style={mutedStyle(theme)}>{STATE_WORDS[p.state]}</span>
      </header>
      {p.camera && <CameraPicture slug={slug} printer={p} pictures={pictures} />}
      {p.out_of_contact && (
        <div className="text-[11px] text-ember-600 dark:text-ember-400" role="note">Not heard from{p.out_of_contact.last_contact ? ` since ${relativeTime(p.out_of_contact.last_contact)}` : ""}: what shows is its last reading.</div>
      )}
      {p.file && <div className="text-xs truncate text-content dark:text-mortar-200" style={textStyle(theme)} title={p.file}>{p.file}</div>}
      {p.progress !== null && (
        <div>
          <div role="progressbar" aria-label={`${p.name} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p.progress)} className="h-1.5 rounded bg-subtle overflow-hidden">
            <div className="h-full bg-cobble-500" style={{ width: `${Math.min(100, Math.max(0, p.progress))}%`, ...accentStyle(theme) }} />
          </div>
          <div className="mt-0.5 text-[11px] text-faint tabular-nums" style={mutedStyle(theme)}>
            {Math.round(p.progress)}%{p.time_left_min !== null ? `, ${p.time_left_min} min left` : ""}{p.stage ? `, ${p.stage}` : ""}
          </div>
        </div>
      )}
      {temps.length > 0 && <div className="text-[11px] text-faint tabular-nums" style={mutedStyle(theme)}>{temps.join(" · ")}</div>}
      <div className="text-[11px] text-faint" style={mutedStyle(theme)}>
        {BED_WORDS[p.bed_state]}
        {p.next_job ? ` · Next: ${p.next_job.name || "a queued job"}` : ""}
        {!p.next_job && p.planned[0] ? ` · Planned: ${p.planned[0].title}${p.planned[0].ready ? "" : " (waiting)"}` : ""}
        {p.lent_to ? ` · ${p.lent_to}` : ""}
      </div>
    </article>
  );
}

function FarmBlock({ slug, source, title, options, theme }: BlockProps) {
  const floor = useAppSource<FloorRead>(slug, source, options, true);
  const pictures = floor.listing.find((s) => s.module === floor.source?.module && s.returns === "image");
  const only = typeof options?.connection === "string" ? options.connection : null;
  const printers = (floor.data?.printers ?? []).filter((p) => !only || p.connection_id === only || p.connection === only);
  return (
    <Frame title={title} theme={theme}>
      {floor.refreshError && <p role="status">Could not refresh. Showing the last answer.</p>}
      {floor.refusal ? <Refused refusal={floor.refusal} theme={theme} />
        : floor.loading || !floor.data ? <div className="text-xs text-faint italic">Loading…</div>
        : printers.length === 0 ? <div className="text-xs text-faint italic py-4">No printers are connected yet.</div>
        : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {printers.map((p, index) => <PrinterCard key={`${p.connection_id}:${p.device_id || index}`} slug={slug} p={p} pictures={pictures} theme={theme} />)}
          </div>
        )}
    </Frame>
  );
}

// ── Print history ────────────────────────────────────────────────────────────

const OUTCOME_WORDS: Record<string, string> = { good: "Good", scrap: "Scrapped" };

function HistoryBlock({ slug, source, title, options, theme }: BlockProps) {
  const history = useAppSource<HistoryRead>(slug, source, options);
  const limit = typeof options?.limit === "number" ? options.limit : 20;
  const data = history.data;
  return (
    <Frame title={title} theme={theme}>
      {history.refusal ? <Refused refusal={history.refusal} theme={theme} />
        : history.loading || !data ? <div className="text-xs text-faint italic">Loading…</div>
        : (
          <div className="space-y-2">
            <div className="text-xs text-faint tabular-nums" style={mutedStyle(theme)} data-testid="history-summary">
              Last {data.days} days: {data.summary.completed} finished, {data.summary.failed} failed, {Math.round(data.summary.filament_g)} g, {data.summary.hours} h
              {data.summary.success !== null ? `, ${data.summary.success}% good` : ""}
            </div>
            {data.prints.length === 0 ? <div className="text-xs text-faint italic py-3">No prints finished in that time.</div> : (
              <ul className={`${CARD} divide-y divide-line dark:divide-slate-700`} style={cardStyle(theme)}>
                {data.prints.slice(0, limit).map((r) => (
                  <li key={r.id} className="px-3 py-2 flex items-center gap-2 text-xs" data-testid="print-row">
                    <span className="flex-1 min-w-0 truncate text-content dark:text-mortar-100" style={textStyle(theme)}>{r.name}</span>
                    <span className="text-faint truncate max-w-[30%]" style={mutedStyle(theme)}>{r.printer}</span>
                    <span className="text-faint whitespace-nowrap" style={mutedStyle(theme)}>{r.status === "completed" ? (r.outcome ? OUTCOME_WORDS[r.outcome] : "Finished") : r.status}</span>
                    <span className="text-faint whitespace-nowrap" style={mutedStyle(theme)}>{relativeTime(r.at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
    </Frame>
  );
}

// ── Activity ─────────────────────────────────────────────────────────────────

function ActivityBlock({ slug, source, title, options, theme }: BlockProps) {
  const limit = typeof options?.limit === "number" ? Math.min(100, Math.max(1, options.limit)) : 20;
  const feed = useAppSource<ActivityRead>(slug, source, { ...options, limit }, true);
  return (
    <Frame title={title} theme={theme}>
      {feed.refusal ? <Refused refusal={feed.refusal} theme={theme} />
        : feed.loading || !feed.data ? <div className="text-xs text-faint italic">Loading…</div>
        : feed.data.items.length === 0 ? <div className="text-xs text-faint italic py-3">Nothing has happened here yet.</div>
        : (
          <ul className={`${CARD} divide-y divide-line dark:divide-slate-700`} style={cardStyle(theme)}>
            {feed.data.items.map((a) => (
              <li key={a.id} className="px-3 py-2 text-xs flex items-start gap-2" data-testid="activity-row">
                <span className="flex-1 min-w-0 text-content dark:text-mortar-100" style={textStyle(theme)}>{a.summary}</span>
                <span className="text-faint whitespace-nowrap" style={mutedStyle(theme)}>{relativeTime(a.when)}</span>
              </li>
            ))}
          </ul>
        )}
    </Frame>
  );
}

// ── What needs the owner ─────────────────────────────────────────────────────

function AttentionBlock({ slug, source, title, theme }: BlockProps) {
  const needs = useAppSource<AttentionRead>(slug, source, undefined, true);
  return (
    <Frame title={title} theme={theme}>
      {needs.refusal ? <Refused refusal={needs.refusal} theme={theme} />
        : needs.loading || !needs.data ? <div className="text-xs text-faint italic">Loading…</div>
        : needs.data.items.length === 0 ? <div className="text-xs text-faint italic py-3" data-testid="attention-clear">Nothing needs you right now.</div>
        : (
          <ul className={`${CARD} divide-y divide-line dark:divide-slate-700`} style={cardStyle(theme)}>
            {needs.data.items.map((a, i) => (
              <li key={`${a.kind}:${i}`} className="px-3 py-2 text-xs space-y-0.5" data-testid="attention-row">
                <div className="flex items-center gap-2">
                  <span className="flex-1 text-content dark:text-mortar-100" style={textStyle(theme)}>{a.what}</span>
                  <span className="tabular-nums font-medium" style={accentStyle(theme)}>{a.count}</span>
                </div>
                {a.examples.length > 0 && <div className="text-faint truncate" style={mutedStyle(theme)}>{a.examples.map((e) => e.title).join(", ")}</div>}
              </li>
            ))}
          </ul>
        )}
    </Frame>
  );
}


type MaterialOutlookRead = { issue?: string | null; items: Array<{ part_id: string; name: string; unit?: string | null; issue: string | null; deliveries_known: boolean; on_hand: number | null; available: number | null; runs_out_on: string | null; first_job: { id: string; name: string } | null; incoming: Array<{ order_id: string; day: string | null; quantity: number; late: boolean }>; undated_jobs: Array<{ job_id: string; job_name: string }> }> };
function MaterialOutlookBlock({ slug, source, title, options, theme }: BlockProps) {
  const read = useAppSource<MaterialOutlookRead>(slug, source, options, true);
  if (read.refusal) return <Refused refusal={read.refusal} theme={theme} />;
  if (read.loading) return <div role="status">Loading material outlook…</div>;
  if (!read.data) return null;
  if (read.data.issue) return <Frame title={title} theme={theme}><p role="status">{read.data.issue}</p></Frame>;
  return <Frame title={title} theme={theme}>{read.data.items.length === 0 && <p>No materials needed by open jobs.</p>}{read.data.items.length > 0 && <div className="hidden md:block overflow-x-auto"><table className="w-full text-sm"><thead><tr>{["Material", "On hand", "Available", "Runs short", "First job", "Deliveries", "Undated jobs"].map(label => <th key={label} className="p-2 text-left">{label}</th>)}</tr></thead><tbody>{read.data.items.map(row => <tr key={row.part_id} className="border-t border-line"><td className="p-2">{row.name}{row.issue && <p>{row.issue}</p>}</td><td className="p-2">{row.issue ? "Unknown" : formatQuantity(row.on_hand, row.unit, BUILTIN_UNITS)}</td><td className="p-2">{row.issue ? "Unknown" : formatQuantity(row.available, row.unit, BUILTIN_UNITS)}</td><td className="p-2">{row.issue ? "Unknown" : row.runs_out_on ? dayLabel(row.runs_out_on) : "Dated work covered"}</td><td className="p-2">{row.first_job?.name ?? "None"}</td><td className="p-2">{!row.deliveries_known ? "Nothing is known about deliveries." : row.incoming.map(delivery => `${formatQuantity(delivery.quantity, row.unit, BUILTIN_UNITS)}: ${delivery.day ? dayLabel(delivery.day) : "date unknown"}${delivery.late ? " (late)" : ""}`).join("; ") || "None"}</td><td className="p-2">{row.undated_jobs.map(job => job.job_name).join(", ") || "None"}</td></tr>)}</tbody></table></div>}{read.refreshError && <p role="status">Could not refresh. Showing the last answer.</p>}<div className="space-y-3 md:hidden">{read.data.items.map(row => <article key={row.part_id} className={`${CARD} p-4`} style={cardStyle(theme)}>
    <h3 className="text-sm font-semibold">{row.name}</h3>
    {row.issue && <p role="status">{row.issue}</p>}
    {!row.deliveries_known && <p>Nothing is known about deliveries.</p>}
    {!row.issue && <p>{formatQuantity(row.on_hand, row.unit, BUILTIN_UNITS)} on hand; {formatQuantity(row.available, row.unit, BUILTIN_UNITS)} free for work. {row.first_job ? `Runs short on ${dayLabel(row.runs_out_on)}; ${row.first_job.name} waits.` : "Dated work is covered by known stock and deliveries."}</p>}
    {row.incoming.map((delivery, index) => <p key={`${delivery.order_id}:${index}`}>{formatQuantity(delivery.quantity, row.unit, BUILTIN_UNITS)} incoming: {delivery.late ? `late, was due on ${dayLabel(delivery.day)}` : delivery.day ? dayLabel(delivery.day) : "arrival date unknown"}.</p>)}
    {row.undated_jobs.map((job, index) => <p key={`${job.job_id}:${index}`}>{job.job_name}: no date.</p>)}
  </article>)}</div></Frame>;
}
