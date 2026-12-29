import { filamentSourceAcknowledgement, filamentSourceKey as keyOf } from "@cobblr/platform-contract/filament-sources";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { errorSentence, useToast } from "@cobblr/platform-web";
import type { FilamentSource, FilamentSourceOption, FilamentSourceView } from "@cobblr/platform-contract/filament-sources";
import { api } from "../../lib/api";
import { useCan } from "../../lib/can";

const labelOf = (option: FilamentSourceOption) => [option.choice.source === "external" ? "External holder" : `AMS ${option.choice.unit + 1}, tray ${option.choice.tray + 1}`, option.present === false ? "empty" : option.material || "material unknown", option.colour || "colour unknown", option.spool?.name || "spool unknown"].join(" · ");

export function FilamentSourceFields({ view, sources, onChange, disabled = false }: { view: FilamentSourceView; sources: FilamentSource[]; onChange: (sources: FilamentSource[]) => void; disabled?: boolean }) {
  return <fieldset className="space-y-2" disabled={disabled}>
    <legend className="text-sm font-medium">Filament sources</legend>
    {view.default_external && <p className="text-sm">With nothing chosen, this print will use the external holder.</p>}
    {view.filaments.map(filament => <label key={filament.filament} className="block text-sm space-y-1">
      <span>File filament {filament.filament + 1}: {[filament.colour, filament.material].filter(Boolean).join(" · ") || "material unknown"}</span>
      <select aria-label={`Source for file filament ${filament.filament + 1}`} className="w-full px-2 py-1.5 text-sm border border-line dark:border-slate-600 rounded bg-surface dark:bg-slate-900" value={sources.find(source => source.filament === filament.filament) ? keyOf(sources.find(source => source.filament === filament.filament)!) : ""} onChange={event => {
        const option = view.options.find(option => keyOf(option.choice) === event.target.value);
        const rest = sources.filter(source => source.filament !== filament.filament);
        onChange(option ? [...rest, { filament: filament.filament, ...option.choice }].sort((a, b) => a.filament - b.filament) : rest);
      }}>
        <option value="">Choose a source</option>
        {view.options.map(option => <option key={keyOf(option.choice)} value={keyOf(option.choice)}>{labelOf(option)}</option>)}
      </select>
    </label>)}
    {view.warnings.map(warning => <p key={warning} className="text-sm text-muted">{warning}</p>)}
    {view.problem && <p role="status" className="text-sm">{view.problem}</p>}
  </fieldset>;
}

export function NewJobFilamentSources({ slug, connectionId, deviceId, fileId, sources, onChange }: { slug: string; connectionId: string; deviceId: string; fileId: string; sources: FilamentSource[] | undefined; onChange: (sources: FilamentSource[]) => void }) {
  const query = useQuery({ queryKey: ["new-job-filament-sources", slug, connectionId, deviceId, fileId], queryFn: () => api.previewDigifabFilamentSources(slug, connectionId, deviceId, fileId), enabled: !!connectionId && !!deviceId && !!fileId, retry: false });
  if (query.isLoading) return <p className="text-sm">Loading filament sources…</p>;
  if (query.error) return <p role="alert">{errorSentence(query.error)}</p>;
  return query.data?.view ? <FilamentSourceFields view={query.data.view} sources={sources ?? query.data.view.sources} onChange={onChange} /> : null;
}

export function JobFilamentSources({ slug, jobId, readOnly = false, onSaved, onReadyChange }: { slug: string; jobId: string; readOnly?: boolean; onSaved?: () => void; onReadyChange?: (ready: boolean) => void }) {
  const mayChoose = useCan("digifab:set-material-sources");
  const toast = useToast();
  const [draft, setDraft] = useState<FilamentSource[] | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const acknowledgedContents = useRef<string | undefined>(undefined);
  const opened = useRef<{ filament_sources: FilamentSource[]; acknowledge_material: boolean } | null>(null);
  const query = useQuery({ queryKey: ["job-filament-sources", slug, jobId], queryFn: () => api.getDigifabFilamentSources(slug, jobId), retry: false });
  const save = useMutation({ mutationFn: () => api.setDigifabFilamentSources(slug, jobId, draft ?? query.data?.view?.sources ?? [], acknowledged, opened.current ?? { filament_sources: query.data?.view?.saved_sources ?? query.data?.view?.sources ?? [], acknowledge_material: query.data?.view?.acknowledged_material ?? false }, acknowledged ? acknowledgedContents.current : undefined), onSuccess: async () => { opened.current = null; acknowledgedContents.current = undefined; setDraft(null); setAcknowledged(false); await query.refetch(); onSaved?.(); }, onError: error => toast.error(errorSentence(error)) });
  useEffect(() => { onReadyChange?.(!query.isLoading && !query.error && !query.data?.view?.problem && draft === null && !acknowledged && !save.isPending); }, [onReadyChange, query.isLoading, query.error, query.data?.view?.problem, draft, acknowledged, save.isPending]);
  if (query.isLoading) return <p className="text-sm">Loading filament sources…</p>;
  if (query.error) return <p role="alert">{errorSentence(query.error)}</p>;
  const view = query.data?.view;
  if (!view) return null;
  const locked = readOnly || !mayChoose || save.isPending;
  const rememberOpened = () => { opened.current ??= structuredClone({ filament_sources: view.saved_sources ?? view.sources, acknowledge_material: view.acknowledged_material ?? false }); };
  return <div className="space-y-3">
    {view.automatic_pool && <p className="text-sm">This pool job can start automatically after its sources are saved.</p>}
    {/* The server's problem judges what is saved; a changed choice is judged when it is saved. */}
    <FilamentSourceFields view={draft === null ? view : { ...view, problem: null }} sources={draft ?? view.sources} disabled={locked} onChange={sources => { rememberOpened(); acknowledgedContents.current = undefined; setDraft(sources); setAcknowledged(false); }} />
    {!readOnly && mayChoose && <>
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={acknowledged} disabled={save.isPending} onChange={event => { rememberOpened(); acknowledgedContents.current = event.target.checked ? filamentSourceAcknowledgement(view, draft ?? view.sources) : undefined; setAcknowledged(event.target.checked); }} />I checked the loaded material and amount and accept the warnings for these sources.</label>
      <button type="button" className="inline-flex items-center gap-1.5 rounded border border-line dark:border-slate-600 hover:border-accent hover:text-accent px-3 py-1.5 text-sm" disabled={save.isPending || draft === null && !acknowledged} onClick={() => save.mutate()}>{view.automatic_pool ? "Save sources and allow pool start" : "Save filament sources"}</button>
      {draft !== null && <p className="text-sm">Save these sources before Send.</p>}
    </>}
  </div>;
}

export function FilamentSourceSummary({ sources }: { sources?: FilamentSource[] }) {
  return <span className="text-xs text-muted">{sources?.length ? sources.map(source => `Filament ${source.filament + 1}: ${source.source === "external" ? "external holder" : `AMS ${source.unit + 1}, tray ${source.tray + 1}`}`).join("; ") : "With nothing chosen, a single-filament print uses the external holder."}</span>;
}
