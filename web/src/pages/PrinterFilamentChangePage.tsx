// "Change filament" at a printer: pick or scan the new spool, start, then one step at a time with the one
// that stands marked, the nozzle's heat, and the question the printer waits on. Made for a thumb at 390 px.
// Cobblr decides every step from what the printer reads (digifab filament-change.ts); this page shows it and
// carries the person's answers. (#10291)
import { useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { errorSentence, FloatingChrome, productName, QueryError, SearchInput, usePageTitle, useRunAction, useToast, WorkspaceLink } from "@cobblr/platform-web";
import { foldForSearch } from "@cobblr/platform-contract/search-text";
import { useActiveOrg } from "../auth/ActiveOrgContext";
import { api, type FilamentChangeView, type SlotSpool } from "../lib/api";
import { useCan } from "../lib/can";
import { resolveScannedThing } from "../lib/scanTarget";
import { ScanOneSheet } from "../components/ScanOneSheet";
import { spoolFacts, Swatch, SpoolSwatchGrid } from "../components/SpoolSwatches";
import { MAIN_ID, SkipToContent } from "../components/a11y/shell-landmarks";

const MARK = { done: "✓", now: "→", next: "·" } as const;
const STATE_WORDS = { done: "done", now: "now", next: "to come" } as const;

function heatLine(view: FilamentChangeView): string {
  if (!view.reachable || !view.heat) return `${view.printer.name} has not reported in the last minute and a half.`;
  const { nozzle, target } = view.heat;
  if (nozzle == null) return "The printer does not say how hot the nozzle is.";
  const now = `Nozzle ${Math.round(nozzle)} °C`;
  return target != null && target >= 50 ? `${now}, heating to ${Math.round(target)} °C` : `${now}, heater off`;
}

export function PrinterFilamentChangePage() {
  const { machineId = "" } = useParams();
  const { activeSlug: slug } = useActiveOrg();
  const qc = useQueryClient();
  const toast = useToast();
  // PRESS-ARGS: the switch carries the printer and on or off; nothing else is required.
  const run = useRunAction();
  const mayRun = useCan("digifab:operate");
  const mayAllow = useCan("digifab:set-material-auto-answer");
  const key = ["filament-change", slug, machineId];
  const q = useQuery({
    queryKey: key,
    queryFn: () => api.digifabFilamentChange(slug, machineId),
    refetchInterval: (query) => (query.state.data?.change?.open ? 2_500 : 15_000),
  });
  const view = q.data;
  const change = view?.change ?? null;
  const open = !!change?.open;
  const question = open ? change?.question ?? null : null;
  usePageTitle(view ? `Change filament: ${view.printer.name}` : "Change filament");

  const [scanning, setScanning] = useState(false);
  const [text, setText] = useState("");
  const [picked, setPicked] = useState<SlotSpool | null>(null);
  const choosing = !!view && (!open || !!question?.scan);
  const spoolsKey = ["slot-question", slug, machineId, view?.slot ?? "1"];
  const spools = useQuery({ queryKey: spoolsKey, queryFn: () => api.digifabSlotQuestion(slug, machineId, view?.slot ?? "1"), enabled: choosing && mayRun === true });

  const after = (next: FilamentChangeView) => { qc.setQueryData(key, next); setText(""); };
  const failed = (e: unknown) => { toast.error(errorSentence(e)); void q.refetch(); };
  const start = useMutation({
    mutationFn: (mode: "change" | "unload" | "load") => api.digifabStartFilamentChange(slug, machineId, { mode, ...(picked && mode !== "unload" ? { part_id: picked.id } : {}) }),
    onSuccess: (next) => { setPicked(null); after(next); },
    onError: failed,
  });
  const answer = useMutation({
    mutationFn: (body: { answer_id: string } | { scanned: string } | { part_id: string }) => api.digifabAnswerFilamentChange(slug, change!.id, body),
    onSuccess: after,
    onError: failed,
  });
  const allow = useMutation({
    mutationFn: (on: boolean) => run({ actionId: "digifab:set-material-auto-answer", args: { machine_id: machineId, mode: on ? "on" : "off" } }),
    onSuccess: () => void q.refetch(),
    onError: failed,
  });
  const busy = start.isPending || answer.isPending || !!change?.busy;

  const scanned = async (code: string) => {
    setScanning(false);
    if (open) { answer.mutate({ scanned: code }); return; }
    try {
      const thing = await resolveScannedThing(slug, code);
      const found = await api.digifabFindSpool(slug, machineId, view?.slot ?? "1", thing?.id ?? code);
      if (found.matches.length === 1) { setPicked(found.matches[0]!); return; }
      setText("");
      toast.info(found.matches.length ? "More than one spool has that code. Pick it below." : `No spool here has that code. Pick one below, or start and say it is not in ${productName()} yet.`);
    } catch (e) { failed(e); }
  };
  const needle = foldForSearch(text.trim());
  const grid = (spools.data?.candidates ?? []).filter((s) => !needle || foldForSearch(`${s.name} ${s.material ?? ""} ${s.asset_id ?? ""}`).includes(needle)).slice(0, 30);
  const picker = (onPick: (s: SlotSpool) => void) => (
    <section className="space-y-3" data-testid="filament-spools">
      <SearchInput placeholder="Search or spool number" aria-label="Search spools" value={text} onChange={setText} />
      {spools.isError && <QueryError what="the spools" onRetry={() => void qc.invalidateQueries({ queryKey: spoolsKey })} />}
      {spools.data && grid.length === 0 && <p className="text-muted">No spool matches that.</p>}
      <SpoolSwatchGrid spools={grid} onPick={onPick} />
    </section>
  );

  return (
    <div className="min-h-screen bg-surface text-content">
      <SkipToContent />
      <main id={MAIN_ID} className="mx-auto max-w-xl space-y-4 p-4 pb-40 pl-[max(1rem,var(--inset-left))] pr-[max(1rem,var(--inset-right))]">
        <WorkspaceLink className="inline-flex min-h-11 items-center rounded border border-line px-3 py-2" slug={slug} to={`/station/printer/${machineId}`}>The printer</WorkspaceLink>
        {q.isError && <QueryError what="this printer" onRetry={() => void q.refetch()} />}
        {view && (
          <>
            <h1 className="text-2xl font-semibold">Change filament: {view.printer.name}</h1>
            {view.linked && <p className="text-sm text-muted" data-testid="filament-heat">{heatLine(view)}</p>}

            {open && change ? (
              <>
                {question ? (
                  <section className="space-y-3 rounded-lg border-2 border-accent p-4" aria-live="polite" data-testid="filament-question">
                    <p className="text-sm font-medium text-muted">Waits for you</p>
                    <p className="text-xl font-semibold">{question.sentence}</p>
                    {question.detail && <p>{question.detail}</p>}
                    {mayRun === true && (
                      <div className="flex flex-col gap-2">
                        {question.answers.map((a) => (
                          <button key={a.id} type="button" disabled={busy} className={`flex min-h-12 w-full items-center justify-center gap-2 rounded-md px-4 text-center ${a.id.endsWith(":stop") ? "mt-2 border border-line" : "bg-accent text-white"}`} onClick={() => answer.mutate({ answer_id: a.id })}>
                            {a.swatch && <Swatch color={a.swatch} size={24} />}
                            {a.label}
                          </button>
                        ))}
                      </div>
                    )}
                    {mayRun === false && <p>Someone who runs machines in this workspace answers this.</p>}
                  </section>
                ) : (
                  <section className="space-y-3 rounded-lg border border-line p-4" data-testid="filament-says">
                    <p aria-live="polite">{change.says}</p>
                    {mayRun === true && change.stop_id && <button type="button" className="min-h-12 w-full rounded-md border border-line px-4" disabled={busy} onClick={() => answer.mutate({ answer_id: change.stop_id! })}>Stop</button>}
                  </section>
                )}
                <ol className="space-y-1" data-testid="filament-steps">
                  {change.steps.map((s) => (
                    <li key={s.id} aria-current={s.state === "now" ? "step" : undefined} className={`flex min-h-11 items-center gap-3 rounded px-3 ${s.state === "now" ? "bg-accent/10 font-semibold" : s.state === "done" ? "text-muted" : ""}`}>
                      <span aria-hidden className="w-4 text-center">{MARK[s.state]}</span>
                      <span>{s.label}<span className="sr-only">, {STATE_WORDS[s.state]}</span></span>
                    </li>
                  ))}
                </ol>
                <p className="text-sm text-muted">{[change.old ? `Comes out: ${change.old}.` : null, change.next ? `Goes in: ${change.next}.` : null].filter(Boolean).join(" ")}</p>
                {mayRun === true && question?.scan && picker((s) => answer.mutate({ part_id: s.id }))}
              </>
            ) : (
              <>
                {change?.ended_at && (
                  <section className="space-y-3 rounded-lg border border-line p-4" data-testid="filament-last">
                    <p>{change.says}</p>
                    {/* the page that adds a spool not recorded yet, and loads it */}
                    <WorkspaceLink className="inline-flex min-h-11 items-center rounded border border-line px-3 py-2" slug={slug} to={`/station/printer/${machineId}/slot/${view.slot}`}>Say which spool is on it</WorkspaceLink>
                  </section>
                )}
                {mayRun === false && <p>Someone who runs machines in this workspace can start this.</p>}
                {mayRun === true && !view.linked && <p>{view.printer.name} is not linked to a connection, so its filament is changed at the printer. Then say which spool is on it on the printer's page.</p>}
                {/* above the spools: the list arrives late and is as long as the shelf, and these must not move under a thumb */}
                {mayRun === true && view.linked && (
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className="min-h-11 rounded border border-line px-3" disabled={busy} onClick={() => start.mutate("unload")}>Only take the old one out</button>
                    <button type="button" className="min-h-11 rounded border border-line px-3" disabled={busy} onClick={() => start.mutate("load")}>Only put a new one in</button>
                  </div>
                )}
                {mayRun === true && view.linked && (picked ? (
                  <section className="space-y-3 rounded-lg border border-line p-4" data-testid="filament-picked">
                    <p className="font-semibold">Goes in</p>
                    <div className="flex items-center gap-3"><Swatch color={picked.color} image={picked.image_path} /><div><div className="font-semibold">{picked.name}</div><div className="text-sm text-muted">{spoolFacts(picked)}</div></div></div>
                    <button type="button" className="min-h-11 rounded border border-line px-3" onClick={() => setPicked(null)}>Another spool</button>
                  </section>
                ) : (
                  <>
                    <h2 className="text-base font-semibold">Which spool goes in?</h2>
                    <p>Scan it, pick it, or start now and say it later.</p>
                    {picker(setPicked)}
                  </>
                ))}
              </>
            )}

            {mayAllow === true && view.linked && (
              <label className="flex min-h-11 items-start gap-3 rounded-lg border border-line p-3">
                <input type="checkbox" className="mt-1 h-5 w-5" checked={view.auto_confirm} disabled={allow.isPending} onChange={(e) => allow.mutate(e.target.checked)} />
                <span>Let {productName()} answer “is it coming out?” when the printer feels filament in its head. It says so each time.</span>
              </label>
            )}
          </>
        )}
        {view?.linked && mayRun === true && (!open || question?.scan || change?.takes_a_spool) && (
          <FloatingChrome anchor="bottom" className="flex gap-2 border-t border-line bg-surface p-3" data-testid="filament-actions">
            <button type="button" className={`min-h-12 flex-1 rounded-md px-3 ${open && question?.scan ? "bg-accent text-white" : "border border-line"}`} disabled={busy} onClick={() => setScanning(true)}>{open && change?.next ? "Scan another spool" : "Scan the spool"}</button>
            {!open && <button type="button" className="min-h-12 flex-1 rounded-md bg-accent px-3 text-white" disabled={busy} onClick={() => start.mutate("change")}>Heat up and start</button>}
          </FloatingChrome>
        )}
        <ScanOneSheet open={scanning} title="Scan the new spool" hint={`Point the camera at the label ${productName()} made for it, or at the barcode on the spool or its box.`} onCode={(c) => void scanned(c)} onClose={() => setScanning(false)} />
      </main>
    </div>
  );
}
