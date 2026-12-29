// /configuration/cutover: move a whole business over from the system it runs on
// now. Read the files, practise on a copy of this workspace until every count
// and total matches, then load them here once.

import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, FileUp, Loader2, X } from "lucide-react";
import { downloadBlob, errorSentence, useConfirm, useMoneyCurrency, usePageTitle, useToast } from "@cobblr/platform-web";
import { CUTOVER_TEMPLATES, cutoverTemplate, type CutoverEntity } from "@cobblr/platform-contract/cutover";
import { centsFromAmount, formatMoney } from "@cobblr/platform-contract/money";
import { api } from "../lib/api";
import { fileToBase64 } from "../lib/sheet-import";
import type { CutoverEntityReport, CutoverMapping, CutoverProblem, CutoverRun, CutoverTab } from "../lib/cutover";
import { practisedWith } from "../lib/cutover";
import { useActiveOrg } from "../auth/ActiveOrgContext";

const button = "inline-flex min-h-11 items-center gap-1.5 rounded border border-line px-3 text-sm text-content hover:bg-subtle disabled:opacity-50";
const primary = "inline-flex min-h-11 items-center gap-1.5 rounded bg-cobble-600 px-4 text-sm font-medium text-white disabled:opacity-50";
const box = "min-h-11 w-full rounded border border-line bg-surface px-2 text-sm text-content";
const card = "space-y-3 rounded-xl border border-line bg-surface p-4";
const heading = "text-sm font-semibold text-content";

const busy = (r: Pick<CutoverRun, "status"> | undefined) => r?.status === "queued" || r?.status === "running";
const figure = (n: number, money: boolean, currency: string) => (money ? formatMoney(centsFromAmount(n), { currency }) : n.toLocaleString(undefined, { maximumFractionDigits: 4 }));
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function CutoverPage() {
  usePageTitle("Move a business here");
  const { activeSlug: slug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const picker = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [files, setFiles] = useState<Array<{ filename: string; file_b64: string }>>([]);
  const [mapping, setMapping] = useState<CutoverMapping>({});
  const [tabs, setTabs] = useState<CutoverTab[] | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  // The read asked for last: an answer to an earlier one is about files no longer picked.
  const asked = useRef(0);
  const [shown, setShown] = useState<string | null>(null);

  const sources = useQuery({ queryKey: ["cutover", slug, "sources"], queryFn: () => api.cutoverSources(slug), enabled: !!slug });
  const runs = useQuery({
    queryKey: ["cutover", slug, "runs"], queryFn: () => api.cutoverRuns(slug), enabled: !!slug,
    refetchInterval: (q) => (q.state.data?.items.some(busy) ? 2_000 : false),
  });
  const failed = (e: unknown) => toast.error(errorSentence(e));
  const source = (typed ?? sources.data?.items[0]?.name ?? "").trim();
  const items = runs.data?.items ?? [];
  const open = items.find((r) => r.id === shown) ?? items[0];
  const running = items.some(busy);

  const read = useMutation({
    mutationFn: (p: { files: typeof files; mapping: CutoverMapping; nth: number }) => api.cutoverRead(slug, { source, files: p.files, mapping: p.mapping, locale: navigator.language }),
    onSuccess: (r, p) => { if (p.nth === asked.current) { setTabs(r.tabs); setFingerprint(r.fingerprint); } },
    onError: (e, p) => { if (p.nth === asked.current) { setFingerprint(null); failed(e); } },
  });
  const run = useMutation({
    mutationFn: (mode: "practice" | "real") => api.cutoverRun(slug, { source, files, mapping, mode, locale: navigator.language, ...(fingerprint ? { fingerprint } : {}) }),
    onSuccess: (r) => { setShown(r.run_id); toast.success("Loading"); },
    onError: failed,
    onSettled: () => void qc.invalidateQueries({ queryKey: ["cutover", slug] }),
  });
  const discard = useMutation({
    mutationFn: (id: string) => api.cutoverDiscard(slug, id),
    onSuccess: () => { toast.success("Copy deleted"); void qc.invalidateQueries({ queryKey: ["cutover", slug] }); void qc.invalidateQueries({ queryKey: ["orgs"] }); },
    onError: failed,
  });

  const again = (nextFiles: typeof files, nextMapping: CutoverMapping) => {
    setFiles(nextFiles);
    setMapping(nextMapping);
    const nth = ++asked.current;
    if (nextFiles.length) read.mutate({ files: nextFiles, mapping: nextMapping, nth });
    else { setTabs(null); setFingerprint(null); }
  };
  // photo-not-kept: an export is a file on this computer; a failed read says so and the file is still there to pick again.
  async function add(list: FileList | null) {
    if (!list?.length) return;
    try {
      const more = await Promise.all([...list].map(async (f) => ({ filename: f.name, file_b64: await fileToBase64(f) })));
      again([...files.filter((f) => !more.some((m) => m.filename === f.filename)), ...more], mapping);
    } catch (e) {
      failed(e);
    } finally {
      if (picker.current) picker.current.value = "";
    }
  }
  async function save(ask: Promise<{ blob: Blob; filename: string }>) {
    try { const f = await ask; downloadBlob(f.blob, f.filename); } catch (e) { failed(e); }
  }
  async function forReal() {
    const practised = practisedWith(items, source, fingerprint);
    const noWayBack = "These records go into this workspace, and there is no one button that takes them all out again.";
    const message = {
      never: `You have not practised this yet. ${noWayBack}`,
      "other-files": `You have not practised with these files as they are now: something was added, left out or read another way since. ${noWayBack}`,
      differed: `The practice with these files did not match on everything. ${noWayBack}`,
      matched: "The practice with these files matched on every count and total. These records go into this workspace now.",
    }[practised];
    if (await confirm({ title: "Load it for real?", message, confirmLabel: "Load it here", destructive: practised !== "matched" })) run.mutate("real");
  }

  const used = tabs?.filter((t) => t.entity) ?? [];
  // No fingerprint: the sheets on screen are an earlier read of other files.
  const ready = !!fingerprint && used.some((t) => t.records > 0) && used.every((t) => !t.rows || !t.missing.length) && !read.isPending && !run.isPending && !running;

  if (runs.isLoading || sources.isLoading) return <p className="text-sm text-muted">Loading…</p>;
  return (
    <div className="space-y-4">
      <section className={card} aria-label="Your files">
        <label className="block text-sm text-content">
          What are you moving from?
          <input className={`${box} mt-1`} value={typed ?? sources.data?.items[0]?.name ?? ""} maxLength={80} placeholder="The name of the old system" onChange={(e) => setTyped(e.target.value)} />
        </label>
        <p className="text-sm text-muted">Export from it, or fill in the templates. Records are matched by the old system's own numbers, so loading a newer export changes them instead of adding them twice.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={primary} disabled={!source || read.isPending} onClick={() => picker.current?.click()}><FileUp size={16} /> Add files</button>
          <button type="button" className={button} onClick={() => void save(api.cutoverWorkbook(slug))}><Download size={16} /> Templates</button>
        </div>
        <input ref={picker} type="file" multiple hidden aria-label="Files to bring in" accept=".csv,.tsv,.xlsx,.xls,.ods" onChange={(e) => void add(e.target.files)} />
        <details className="text-sm">
          <summary className="min-h-9 cursor-pointer py-2 text-content">One template at a time</summary>
          <ul className="divide-y divide-line">
            {CUTOVER_TEMPLATES.map((t) => (
              <li key={t.entity} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0"><span className="text-content">{t.label}</span><span className="block text-xs text-muted">{t.about}</span></span>
                <button type="button" className={`${button} shrink-0`} aria-label={`Download the ${t.label.toLowerCase()} template`} title={`Download the ${t.label.toLowerCase()} template`} onClick={() => void save(api.cutoverSheet(slug, t.entity))}><Download size={16} /></button>
              </li>
            ))}
          </ul>
        </details>
        {files.length > 0 && (
          <ul className="flex flex-wrap gap-2">
            {files.map((f) => (
              <li key={f.filename} className="inline-flex max-w-full items-center gap-1 rounded border border-line pl-2 text-sm text-content">
                <span className="truncate">{f.filename}</span>
                <button type="button" className="p-2.5 text-muted" aria-label={`Leave out ${f.filename}`} title={`Leave out ${f.filename}`} onClick={() => again(files.filter((x) => x !== f), mapping)}><X size={14} /></button>
              </li>
            ))}
          </ul>
        )}
        {read.isPending && <p className="flex items-center gap-2 text-sm text-muted"><Loader2 size={14} className="animate-spin" /> Reading…</p>}
      </section>

      {tabs && (
        <section className={card} aria-label="What the files hold">
          <h2 className={heading}>What the files hold</h2>
          <ul className="divide-y divide-line">
            {tabs.map((t) => (
              <li key={t.sheet} className="py-3">
                <Tab tab={t} onChange={(next) => again(files, { ...mapping, [t.sheet]: next })} />
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={primary} disabled={!ready || run.isPending} onClick={() => run.mutate("practice")}>{run.isPending && <Loader2 size={14} className="animate-spin" />} Practise on a copy</button>
            <button type="button" className={button} disabled={!ready || run.isPending} onClick={() => void forReal()}>Load it for real</button>
          </div>
          <p className="text-xs text-muted">A practice makes a second workspace with this one's setup and loads the files there. Nothing here changes.</p>
        </section>
      )}

      {open && (
        <section className={card} aria-label="Result">
          <Result run={open} onDiscard={async () => {
            if (await confirm({ title: "Delete the practice copy?", message: "The copy and everything in it is deleted. This workspace and this report stay.", confirmLabel: "Delete the copy", destructive: true })) discard.mutate(open.id);
          }} discarding={discard.isPending} />
        </section>
      )}

      {items.length > 1 && (
        <section className={card} aria-label="Earlier loads">
          <h2 className={heading}>Every load</h2>
          <ul className="divide-y divide-line">
            {items.map((r) => (
              <li key={r.id}>
                <button type="button" className="flex min-h-11 w-full items-center justify-between gap-3 py-2 text-left text-sm" aria-current={r.id === open?.id} onClick={() => setShown(r.id)}>
                  <span className="min-w-0 truncate text-content">{r.mode === "practice" ? "Practice" : "For real"} from {r.source}<span className="block text-xs text-muted">{when(r.created_at)}</span></span>
                  <span className="shrink-0 text-xs text-muted">{outcome(r)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function outcome(r: CutoverRun): string {
  if (busy(r)) return "Loading";
  if (r.status === "failed") return "Stopped";
  return r.report?.ties ? "Everything matches" : "Differences";
}

function Tab({ tab, onChange }: { tab: CutoverTab; onChange: (m: CutoverMapping[string]) => void }) {
  const currency = useMoneyCurrency();
  const t = tab.entity ? cutoverTemplate(tab.entity) : null;
  const totals = t?.totals.map((x) => `${x.label.toLowerCase()} ${figure(tab.totals[x.key] ?? 0, !!x.money, currency)}`) ?? [];
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:items-center">
        <span className="min-w-0 truncate text-sm font-medium text-content">{tab.sheet}</span>
        <select className={box} aria-label={`What ${tab.sheet} is`} value={tab.entity ?? ""} onChange={(e) => onChange({ entity: (e.target.value || null) as CutoverEntity | null })}>
          <option value="">Leave this one out</option>
          {CUTOVER_TEMPLATES.map((x) => <option key={x.entity} value={x.entity}>{x.label}</option>)}
        </select>
      </div>
      {t && (tab.missing.length > 0
        ? <p role="alert" className="text-sm text-content">Pick the column for {tab.missing.join(", ")}.</p>
        : <p className="text-sm text-muted">{[count(tab.records, "record"), ...totals].join(", ")}</p>)}
      {t && (
        <details open={tab.missing.length > 0 && tab.rows > 0}>
          <summary className="min-h-9 cursor-pointer py-2 text-sm text-content">Columns</summary>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {t.columns.map((c) => (
              <label key={c.key} className="block text-xs text-muted">
                {c.label}{c.required ? " (needed)" : ""}
                <select className={`${box} mt-1`} value={tab.columns[c.key] ?? ""} onChange={(e) => onChange({ entity: tab.entity, columns: { ...tab.columns, [c.key]: e.target.value || null } })}>
                  <option value="">Not in this file</option>
                  {tab.headings.map((h) => <option key={h} value={h}>{h}</option>)}
                </select>
              </label>
            ))}
          </div>
        </details>
      )}
      <Problems list={tab.problems} total={tab.problem_count} />
    </div>
  );
}

function Problems({ list, total }: { list: CutoverProblem[]; total: number }) {
  if (!total) return null;
  return (
    <details>
      <summary className="min-h-9 cursor-pointer py-2 text-sm text-content">{count(total, "row")} left out</summary>
      <ul className="space-y-1 text-sm text-muted">
        {list.map((p, i) => <li key={i} className="break-words">{p.sheet}{p.row ? `, row ${p.row}` : ""}: {p.problem}</li>)}
        {total > list.length && <li>and {(total - list.length).toLocaleString()} more</li>}
      </ul>
    </details>
  );
}

function Result({ run, onDiscard, discarding }: { run: CutoverRun; onDiscard: () => void; discarding: boolean }) {
  const name = run.mode === "practice" ? "Practice" : "Loaded for real";
  const r = run.report;
  return (
    <>
      <h2 className={heading}>{name} from {run.source}, {when(run.created_at)}</h2>
      {busy(run) && <p role="status" className="flex items-center gap-2 text-sm text-muted"><Loader2 size={14} className="animate-spin" /> Loading. You can leave this page.</p>}
      {run.error && <p role="alert" className="text-sm text-content">{run.error}</p>}
      {r && (
        <>
          <p className="text-base font-semibold text-content">{r.ties ? "Every count and total matches the files." : "Not everything matches the files."}</p>
          {r.last && (r.last.same
            ? <p className="text-sm text-content">The same totals as the {r.last.mode === "practice" ? "practice" : "load"} on {when(r.last.at)}.</p>
            : <div className="text-sm text-content">Different from the {r.last.mode === "practice" ? "practice" : "load"} on {when(r.last.at)}:<ul className="list-disc pl-5 text-muted">{r.last.differences.map((d) => <li key={d}>{d}</li>)}</ul></div>)}
          <ul className="divide-y divide-line border-y border-line">{r.entities.map((e) => <li key={e.entity} className="py-3"><EntityResult e={e} /></li>)}</ul>
          <Problems list={r.problems} total={r.problem_count} />
        </>
      )}
      {run.mode === "practice" && run.target_slug && !busy(run) && (run.discarded_at
        ? <p className="text-sm text-muted">The copy was deleted.</p>
        : (
          <div className="flex flex-wrap gap-2">
            <a className={button} href={`/w/${run.target_slug}`}>Look around the copy</a>
            <button type="button" className={button} disabled={discarding} onClick={onDiscard}>Delete the copy</button>
          </div>
        ))}
    </>
  );
}

function EntityResult({ e }: { e: CutoverEntityReport }) {
  const currency = useMoneyCurrency();
  const did = ([["new", e.created], ["changed", e.updated], ["already the same", e.unchanged], ["left out", e.refused]] as const).filter(([, n]) => n > 0).map(([w, n]) => `${n.toLocaleString()} ${w}`);
  return (
    <div className="space-y-1 text-sm">
      <p className="flex flex-wrap justify-between gap-x-3"><span className="font-medium text-content">{e.label}</span><span className="text-content">{e.held ? `${e.in_file.toLocaleString()} counted, not loaded` : `${e.landed.toLocaleString()} of ${e.in_file.toLocaleString()} here`}</span></p>
      {e.held && <p className="text-muted">{e.held}</p>}
      {!e.held && did.length > 0 && <p className="text-muted">{did.join(", ")}</p>}
      {e.totals.map((t) => (
        <p key={t.key} className="flex flex-wrap justify-between gap-x-3 text-muted">
          <span>{t.label}</span>
          <span className={t.same || e.held ? "" : "font-semibold text-content"}>{t.landed === null ? `${figure(t.file, t.money, currency)} in the file` : t.same ? `${figure(t.file, t.money, currency)}, matches` : `${figure(t.file, t.money, currency)} in the file, ${figure(t.landed, t.money, currency)} here`}</span>
        </p>
      ))}
      {e.no_longer_in_file > 0 && <p className="text-muted">{count(e.no_longer_in_file, "record")} loaded before {e.no_longer_in_file === 1 ? "is" : "are"} not in this file. {e.no_longer_in_file === 1 ? "It was" : "They were"} left as {e.no_longer_in_file === 1 ? "it is" : "they are"}.</p>}
    </div>
  );
}
