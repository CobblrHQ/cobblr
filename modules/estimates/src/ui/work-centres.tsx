import { DatedRates } from "./dated-rates.js";
// Work centres: where work is done and what an hour of it costs.

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContributedDetailPanels, CreateDraftNote, CustomFieldsPanel, editOf, errorSentence, FieldPack, fieldNeed, isRecordGone, MoneyInput, NumberField, QueryError, RecordFormModal, RecordGone, SegmentedChoice, useConfirm, useCreateDraft, useMoneyCurrency, useRecordAsOpened, useRoleAtLeast, useToast } from "@cobblr/platform-web";
import { ADMIN_TIER } from "@cobblr/platform-contract/org-roles";
import { textHas } from "@cobblr/platform-contract/search-text";
import type { EstimatesApi, WorkCentreView } from "./api.js";
import { amount, duration, Field, money, primary, secondary } from "./bits.js";

export function WorkCentreList({ api, q, onOpen }: { api: EstimatesApi; q: string; onOpen: (id: string) => void }) {
  const currency = useMoneyCurrency();
  const centres = useQuery({ queryKey: ["work-centres", api.slug], queryFn: () => api.listWorkCentres() });
  if (centres.isError) return <QueryError what="the work centres" onRetry={() => void centres.refetch()} />;
  if (!centres.data) return <p className="text-sm text-muted">Loading…</p>;
  const shown = centres.data.items.filter((c) => textHas(c.name, q));
  if (!shown.length) return <p className="text-sm text-muted">{q ? "No work centres match." : "No work centres yet. Add each place work is done, a booth, an oven, a lathe, with what an hour of it costs."}</p>;
  return (
    <ul className="divide-y divide-line rounded border border-line dark:divide-slate-700 dark:border-slate-700">
      {shown.map((c) => (
        <li key={c.id}>
          <button type="button" onClick={() => onOpen(c.id)} className="flex min-h-[56px] w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-subtle dark:hover:bg-slate-800">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-content dark:text-mortar-100">{c.name}{!c.active && <span className="ml-2 text-xs font-normal text-muted">not in use</span>}</span>
              <span className="block text-xs text-muted">{typeof c.labour_rate === "number" && typeof c.machine_rate === "number" ? c.rate_missing ? "Not costed" : `${money(c.labour_rate + c.machine_rate, currency)} an hour` : ""}{c.basis === "load" && c.pieces_per_load ? `, ${amount(c.pieces_per_load)} pieces a load` : ""}{c.minutes_per_day !== null ? `, ${duration(c.minutes_per_day)} a day` : ""}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

const BLANK = { name: "", description: null as string | null, basis: "piece" as "piece" | "load", labour_rate: null as number | null, machine_rate: null as number | null, setup_rate: null as number | null, pieces_per_load: null as number | null, load_minutes: null as number | null, stations: 1, hours_per_day: null as number | null, active: true, notes: null as string | null };
type Values = typeof BLANK;
const valuesOf = (c: WorkCentreView): Values => Object.fromEntries(Object.keys(BLANK).map((k) => [k, c[k as keyof Values]])) as unknown as Values;

/** `id` null is a new one. */
export function WorkCentreModal({ api, id, onClose }: { api: EstimatesApi; id: string | null; onClose: () => void }) {
  const centre = useQuery({ queryKey: ["work-centres", api.slug, id], queryFn: () => api.getWorkCentre(id!), enabled: id !== null });
  const found = id ? centre.data : undefined;
  return (
    <RecordFormModal open onClose={onClose} title={id ? found?.name ?? "Work centre" : "New work centre"}>
      {id && centre.isError && (isRecordGone(centre.error) ? <RecordGone slug={api.slug} getToken={api.getToken} kind="estimates:work-centre" id={id} noun="work centre" kept={!!found} /> : <QueryError what="this work centre" onRetry={() => void centre.refetch()} />)}
      {id && centre.isLoading && <p className="text-sm text-muted">Loading…</p>}
      {(!id || found) && <WorkCentreForm key={id ?? "new"} api={api} centre={found ?? null} onClose={onClose} />}
    </RecordFormModal>
  );
}

function WorkCentreForm({ api, centre, onClose }: { api: EstimatesApi; centre: WorkCentreView | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const currency = useMoneyCurrency();
  const opened = useRecordAsOpened(centre);
  const [v, setV] = useState<Values>(() => (opened ? valuesOf(opened) : BLANK));
  const set = (p: Partial<Values>) => setV((x) => ({ ...x, ...p }));
  // Rates set what every estimate charges: the server lets only an admin write them.
  const runs = useRoleAtLeast(ADMIN_TIER);
  const draft = useCreateDraft({ form: "estimates:new-work-centre", slug: api.slug, token: api.getToken(), open: !opened, values: v, empty: BLANK, restore: setV });
  const again = () => void qc.invalidateQueries({ queryKey: ["work-centres", api.slug] });
  const save = useMutation({
    mutationFn: () => (opened ? api.updateWorkCentre(opened.id, editOf(valuesOf(opened), v)) : api.createWorkCentre({ ...v, labour_rate: v.labour_rate ?? undefined, machine_rate: v.machine_rate ?? undefined })),
    onSuccess: () => { if (!opened) draft.clear(); toast.success(opened ? "Saved." : "Work centre added."); again(); onClose(); },
  });
  const remove = useMutation({ mutationFn: () => api.deleteWorkCentre(opened!.id), onSuccess: () => { toast.success("Work centre deleted."); again(); onClose(); }, onError: (e) => toast.error(errorSentence(e)) });
  const meta = useMutation({ mutationFn: (metadata: Record<string, unknown>) => api.updateWorkCentre(opened!.id, editOf({ metadata: centre!.metadata }, { metadata })), onSuccess: again, onError: (e) => toast.error(errorSentence(e)) });
  const hourlyFields = <fieldset disabled={!runs}><FieldPack maxCols={3} items={[
          { need: fieldNeed("labour_rate", { control: "money", label: "Labour, an hour" }), node: <Field label="Labour, an hour"><MoneyInput live storage="amount" currency={currency} value={v.labour_rate} onCommit={(n) => set({ labour_rate: n })} ariaLabel="Labour rate an hour" /></Field> },
          { need: fieldNeed("machine_rate", { control: "money", label: "Machine, an hour" }), node: <Field label="Machine, an hour" hint="Power, space, wear"><MoneyInput live storage="amount" currency={currency} value={v.machine_rate} onCommit={(n) => set({ machine_rate: n })} ariaLabel="Machine rate an hour" /></Field> },
          { need: fieldNeed("setup_rate", { control: "money", label: "Setup, an hour" }), node: <Field label="Setup, an hour" hint="Empty: the labour rate"><MoneyInput live storage="amount" currency={currency} value={v.setup_rate} onCommit={(n) => set({ setup_rate: n })} ariaLabel="Setup rate an hour" /></Field> },
        ]} /></fieldset>;
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      {!opened && <CreateDraftNote draft={draft} />}
      <fieldset disabled={!runs} className="min-w-0 space-y-3">
        <Field label="Name"><input className="input" value={v.name} onChange={(e) => set({ name: e.target.value })} placeholder="Powder booth, cure oven, lathe" /></Field>
        {!opened && hourlyFields}
        <div><span className="mb-1 block text-xs text-muted">Work runs</span><SegmentedChoice label="Work runs" value={v.basis} disabled={!runs} options={[{ value: "piece", label: "Piece by piece" }, { value: "load", label: "A load at a time" }]} onChange={(basis) => set({ basis })} /></div>
        {v.basis === "load" && (
          <FieldPack maxCols={2} items={[
            { need: fieldNeed("pieces_per_load", { control: "number", label: "Pieces a load" }), node: <Field label="Pieces a load"><NumberField className="input" min={0} value={v.pieces_per_load} onChange={(n) => set({ pieces_per_load: n > 0 ? n : null })} onClear={() => set({ pieces_per_load: null })} label="Pieces a load" /></Field> },
            { need: fieldNeed("load_minutes", { control: "number", label: "Minutes a load" }), node: <Field label="Minutes a load"><NumberField className="input" min={0} value={v.load_minutes} onChange={(n) => set({ load_minutes: n })} onClear={() => set({ load_minutes: null })} label="Minutes a load" /></Field> },
          ]} />
        )}
        <FieldPack maxCols={2} items={[
          { need: fieldNeed("stations", { control: "number", label: "How many of them" }), node: <Field label="How many of them"><NumberField className="input" integer min={1} value={v.stations} onChange={(n) => { if (n >= 1) set({ stations: n }); }} label="How many of them" /></Field> },
          { need: fieldNeed("hours_per_day", { control: "number", label: "Hours a day" }), node: <Field label="Hours a day"><NumberField className="input" min={0} max={24} value={v.hours_per_day} onChange={(n) => set({ hours_per_day: n > 0 ? n : null })} onClear={() => set({ hours_per_day: null })} label="Hours a day" /></Field> },
        ]} />
        <Field label="Notes"><textarea rows={2} className="input" value={v.notes ?? ""} onChange={(e) => set({ notes: e.target.value || null })} /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={v.active} onChange={(e) => set({ active: e.target.checked })} /><span>In use, offered on new estimates</span></label>
        {opened && <CustomFieldsPanel entityKind="estimates:work-centre" entityId={opened.id} values={centre!.metadata} onCommit={(name, value) => meta.mutate({ [name]: value })} />}
      </fieldset>
      {opened && <ContributedDetailPanels target="estimates:work-centre" ctx={{ slug: api.slug, entityId: opened.id, entityTitle: opened.name }} />}
      {opened && <DatedRates api={api} centre={opened} maySet={runs} fallback={hourlyFields} />}
      {save.isError && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{errorSentence(save.error)}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {opened && runs && <button type="button" disabled={remove.isPending} className="px-3 py-2 text-sm text-red-700 hover:underline dark:text-red-300" onClick={async () => { if (await confirm({ title: `Delete ${opened.name}?`, message: "Draft estimates that use it will need another work centre. To keep it for later, turn off In use instead.", confirmLabel: "Delete", destructive: true })) remove.mutate(); }}>Delete</button>}
        <span className="flex-1" />
        <button type="button" onClick={onClose} className={secondary}>Cancel</button>
        {runs && <button type="submit" disabled={save.isPending || !v.name.trim()} className={primary}>{opened ? "Save" : "Add"}</button>}
      </div>
    </form>
  );
}
