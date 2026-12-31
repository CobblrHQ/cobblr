// One estimate, priced as it is typed: the price table is worked out here by
// the same function the server stores and quotes with.

import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ContributedDetailPanels, CustomFieldsPanel, editOf, errorSentence, FieldPack, fieldNeed, isRecordGone, Modal, MoneyInput, NumberField, QueryError, RecordGone, SegmentedChoice, useConfirm, useRecordAsOpened, useToast, useCan, useRunAction } from "@cobblr/platform-web";
import { priceQuantity, ratesFrom, whatIsMissing } from "../pricing.js";
import type { Estimate, EstimateFields, EstimatesApi, WorkCentreView } from "./api.js";
import { amount, day, Field, money, NamePicker, primary, quiet, secondary, Section, StatusPill } from "./bits.js";
import { AcceptDialog, QuoteDialog, readQuantities } from "./estimate-dialogs.js";
import { Charges, Materials, Operations, Services } from "./estimate-lines.js";
import { PriceTable } from "./prices.js";

const FIELDS = ["part_name", "part_id", "part_number", "customer_part", "description", "customer_id", "customer_name", "customer_email", "quantities", "operations", "materials", "services", "charges", "scrap_pct", "markup_mode", "markup_pct", "minimum_charge", "valid_until", "customer_po", "notes"] as const;
const fieldsOf = (e: Estimate) => Object.fromEntries(FIELDS.map((k) => [k, e[k]])) as unknown as EstimateFields;

/** Wider than one column of the pack and no wider than two. */
const TWO_COLUMNS = 280;

type Dialog = "quote" | "accept" | null;

export function EstimateModal({ api, id, onClose, onOpen, onOpenJob }: { api: EstimatesApi; id: string; onClose: () => void; onOpen: (id: string) => void; onOpenJob: (id: string) => void }) {
  const [dirty, setDirty] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const confirm = useConfirm();
  const estimate = useQuery({ queryKey: ["estimate", api.slug, id], queryFn: () => api.getEstimate(id), refetchOnWindowFocus: false });
  const centres = useQuery({ queryKey: ["work-centres", api.slug], queryFn: () => api.listWorkCentres() });
  const leave = async (then: () => void) => {
    if (dirty && !(await confirm({ title: "Leave without saving?", message: "What you changed on this estimate is not saved yet.", confirmLabel: "Leave", destructive: true }))) return;
    setDirty(false);
    then();
  };
  const e = estimate.data;
  // A save re-seeds the form with what the server kept. Someone else's save does not, while this one holds changes.
  const live = `${e?.id}:${e?.updated_at}`;
  const seed = useRef(live);
  if (!dirty) seed.current = live;
  return (
    <Modal open onClose={() => void leave(onClose)} size="xl" dismissOnBackdrop={!dirty} title={e ? `${e.number}${e.version > 1 ? ` version ${e.version}` : ""} · ${e.part_name}` : "Estimate"}>
      {estimate.isError && (isRecordGone(estimate.error) ? <RecordGone slug={api.slug} getToken={api.getToken} kind="estimates:estimate" id={id} noun="estimate" kept={false} /> : <QueryError what="this estimate" onRetry={() => void estimate.refetch()} />)}
      {centres.isError && <QueryError what="the work centres" onRetry={() => void centres.refetch()} />}
      {(estimate.isLoading || centres.isLoading) && <p className="text-sm text-muted">Loading…</p>}
      {e && centres.data && <Editor key={seed.current} api={api} loaded={e} centres={centres.data.items} setDirty={setDirty} dialog={dialog} setDialog={setDialog} leave={leave} onClose={onClose} onOpen={onOpen} onOpenJob={onOpenJob} />}
    </Modal>
  );
}

function Editor({ api, loaded, centres, setDirty, dialog, setDialog, leave, onClose, onOpen, onOpenJob }: { api: EstimatesApi; loaded: Estimate; centres: readonly WorkCentreView[]; setDirty: (d: boolean) => void; dialog: Dialog; setDialog: (d: Dialog) => void; leave: (then: () => void) => Promise<void>; onClose: () => void; onOpen: (id: string) => void; onOpenJob: (id: string) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const e = useRecordAsOpened(loaded);
  const [v, setV] = useState<EstimateFields>(() => fieldsOf(e));
  const maySaveMarkup = useCan("builds:set-estimate-markup");
  // PRESS-ARGS: the saved default needs only the markup on cost entered in this form.
  const press = useRunAction();
  const usual = useMutation({
    mutationFn: async () => {
      const out = await press({ actionId: "builds:set-estimate-markup", args: { markup_pct: v.markup_pct } });
      const result = out.result as { ok?: boolean; error?: string } | undefined;
      if (!out.ok || result?.ok === false) throw new Error(result?.error ?? "The usual markup could not be saved.");
    },
    onSuccess: () => toast.success("New estimates will start with this markup."),
    onError: (error) => toast.error(errorSentence(error)),
  });
  const [quantityText, setQuantityText] = useState(e.quantities.join(", "));
  const [notice, setNotice] = useState<string | null>(null);
  const locked = e.status !== "draft";
  const set = (patch: Partial<EstimateFields>) => { setV((x) => ({ ...x, ...patch })); setDirty(true); setNotice(null); };
  const edit = editOf(fieldsOf(e), v);
  const changed = Object.keys(edit.body).length > 0;

  const rates = useMemo(() => ratesFrom(centres), [centres]);
  const prices = useMemo(() => (locked || typeof v.markup_pct !== "number" ? (e.prices ?? []) : v.quantities.map((q) => priceQuantity({ ...v, currency: e.currency }, q, rates))), [locked, e, v, rates]);
  const missing = locked ? [] : whatIsMissing(v, rates);

  const noProfit = v.markup_pct === 0 ? `The ${v.markup_mode} is 0%, so no profit is added to the cost. Sold at cost.` : null;

  const refresh = async () => {
    setDirty(false);
    void qc.invalidateQueries({ queryKey: ["estimates", api.slug] });
    await qc.invalidateQueries({ queryKey: ["estimate", api.slug, e.id] });
  };
  const failed = (x: unknown) => setNotice(errorSentence(x));
  const save = useMutation({ mutationFn: async () => (changed ? api.updateEstimate(e.id, edit) : null), onError: failed });
  const saveOnly = () => save.mutate(undefined, { onSuccess: () => { toast.success("Saved."); void refresh(); } });
  const saveThenQuote = () => save.mutate(undefined, { onSuccess: () => { void refresh().then(() => setDialog("quote")); } });
  const goTo = (what: () => Promise<Estimate>, said: string) => ({ mutationFn: what, onSuccess: (made: Estimate) => { toast.success(said); void refresh(); onOpen(made.id); } });
  const version = useMutation({ ...goTo(() => api.newVersion(e.id), "A new version is open to change."), onError: failed });
  const copy = useMutation({ ...goTo(() => api.copyEstimate(e.id), "Copied to a new estimate."), onError: failed });
  const fromLast = useMutation({ ...goTo(() => api.estimateFromJob(e.last_job!.id), "A new estimate has the times the last job took."), onError: failed });
  const decline = useMutation({ mutationFn: () => api.decline(e.id), onSuccess: () => { toast.success("Marked declined."); void refresh(); }, onError: failed });
  const remove = useMutation({ mutationFn: () => api.deleteEstimate(e.id), onSuccess: () => { toast.success("Estimate deleted."); void qc.invalidateQueries({ queryKey: ["estimates", api.slug] }); setDirty(false); onClose(); }, onError: failed });
  const saveMeta = useMutation({ mutationFn: (metadata: Record<string, unknown>) => api.updateEstimate(e.id, editOf({ metadata: loaded.metadata }, { metadata })), onSuccess: (saved) => { qc.setQueryData<Estimate>(["estimate", api.slug, e.id], (old) => old && { ...old, metadata: saved.metadata }); }, onError: failed });
  const busy = [save, version, copy, fromLast, decline, remove].some((m) => m.isPending);
  const newer = e.superseded_by;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
        <StatusPill status={newer ? "replaced" : e.status} />
        {e.versions.length > 1 && e.versions.map((x) => (x.id === e.id ? <span key={x.id}>version {x.version}</span> : <button key={x.id} type="button" className={quiet} onClick={() => void leave(() => onOpen(x.id))}>version {x.version}</button>))}
        {e.copied_from && <span>From {e.copied_from.kind === "job" ? "job " : ""}{e.copied_from.label}{e.copied_from.learned?.length ? `, with what it really took on ${e.copied_from.learned.join(", ")}` : ""}</span>}
        {e.order_id && <Link className="text-accent hover:underline" to={`/sales/${e.order_id}`}>Order and quote</Link>}
        {e.job && <button type="button" className={quiet} onClick={() => void leave(() => onOpenJob(e.job!.id))}>Job {e.job.number}</button>}
      </div>
      {e.last_job && !locked && (
        <div data-testid="last-job" className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-subtle/60 px-3 py-2 text-sm dark:border-slate-700">
          <span>Job {e.last_job.number} made {amount(e.last_job.qty)} of these: estimated {money(e.last_job.estimated, e.currency)}, took {money(e.last_job.actual, e.currency)}{e.last_job.scrap > 0 ? `, ${amount(e.last_job.scrap)} scrapped` : ""}.</span>
          <button type="button" disabled={busy} className={quiet} onClick={() => void leave(() => fromLast.mutate())}>Estimate from its times</button>
        </div>
      )}

      <section aria-label="Prices" className="space-y-2">
        <PriceTable prices={prices} currency={e.currency} marked={e.accepted_qty ?? e.quoted_qty} />
        {missing.length > 0 && <ul data-testid="missing" className="list-disc space-y-0.5 pl-5 text-sm text-amber-700 dark:text-amber-300">{missing.map((m) => <li key={m}>{m}</li>)}</ul>}
      </section>

      <fieldset disabled={locked || busy} className="min-w-0 space-y-4">
        <FieldPack maxCols={2} items={[
          { need: fieldNeed("customer", { control: "picker", label: "Customer" }), node: <div><span className="mb-1 block text-xs text-muted">Customer</span><NamePicker api={api} kind="sales:customer" sayOnFile label="Customer" name={v.customer_name ?? ""} linkedId={v.customer_id} onChange={(name, o) => set({ customer_name: name || null, customer_id: o?.id ?? null, ...(o && typeof o.fields.email === "string" && o.fields.email ? { customer_email: o.fields.email } : {}) })} /></div> },
          { need: fieldNeed("customer_email", { control: "text", label: "Customer email" }), node: <Field label="Customer email"><input type="email" className="input" value={v.customer_email ?? ""} onChange={(x) => set({ customer_email: x.target.value || null })} /></Field> },
          { need: fieldNeed("part", { control: "picker", label: "Part" }), node: <div><span className="mb-1 block text-xs text-muted">Part</span><NamePicker api={api} kind="inventory:part" label="Part" name={v.part_name} linkedId={v.part_id} onChange={(name, o) => set({ part_name: name, part_id: o?.id ?? null })} /></div> },
          { need: fieldNeed("part_number", { control: "text", label: "Part number" }), node: <Field label="Part number"><input className="input" value={v.part_number ?? ""} onChange={(x) => set({ part_number: x.target.value || null })} /></Field> },
          { need: { ...fieldNeed("customer_part", { control: "checkbox", label: "The customer sends us the parts" }), full: true }, node: <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={v.customer_part} onChange={(x) => set({ customer_part: x.target.checked })} /><span>The customer sends us the parts, so none come out of our stock</span></label> },
          { need: { ...fieldNeed("description", { control: "text", label: "What is asked for" }), full: true }, node: <Field label="What is asked for"><textarea rows={2} className="input" value={v.description ?? ""} onChange={(x) => set({ description: x.target.value || null })} placeholder="Drawing, finish, colour, thickness" /></Field> },
        ]} />

        <Operations lines={v.operations} centres={centres} onChange={(operations) => set({ operations })} locked={locked} />
        {!locked && centres.length === 0 && <p className="text-sm text-amber-700 dark:text-amber-300">There are no work centres yet, so time has no rate. <Link className="underline" to="/estimates/work-centres" onClick={(x) => { if (changed) { x.preventDefault(); setNotice("Save this estimate first, then add a work centre."); } }}>Add one</Link>.</p>}
        <Materials api={api} lines={v.materials} currency={e.currency} onChange={(materials) => set({ materials })} locked={locked} />
        <Services lines={v.services} currency={e.currency} onChange={(services) => set({ services })} locked={locked} />
        <Charges lines={v.charges} currency={e.currency} onChange={(charges) => set({ charges })} locked={locked} />

        <Section title="Pricing">
          <FieldPack items={[
            { need: { key: "quantities", minPx: TWO_COLUMNS }, node: <Field label="Quantities to price">
              <input className="input" value={quantityText} onChange={(x) => { setQuantityText(x.target.value); const r = readQuantities(x.target.value); if (!r.bad.length) set({ quantities: r.quantities }); }} placeholder="10, 50, 200" />
            </Field> },
            { need: fieldNeed("scrap_pct", { control: "number", label: "Scrap allowance, %" }), node: <Field label="Scrap allowance, %"><NumberField className="input" min={0} max={95} value={v.scrap_pct} onChange={(n) => { if (n <= 95) set({ scrap_pct: n }); }} label="Scrap allowance percent" /></Field> },
            { need: fieldNeed("valid_until", { control: "date", label: "Good until" }), node: <Field label="Good until"><input type="date" className="input" value={v.valid_until ?? ""} onChange={(x) => set({ valid_until: x.target.value || null })} /></Field> },
            ...((typeof v.markup_pct === "number") ? [{ need: { key: "markup_mode", minPx: TWO_COLUMNS }, node: <div className="min-w-0"><span className="mb-1 block text-xs text-muted">Profit as</span><SegmentedChoice label="Profit as" value={v.markup_mode} disabled={locked} options={[{ value: "markup", label: "Markup on cost" }, { value: "margin", label: "Margin of price" }]} onChange={(markup_mode) => set({ markup_mode, ...(markup_mode === "margin" && v.markup_pct >= 100 ? { markup_pct: 50 } : {}) })} /></div> },
            { need: fieldNeed("markup_pct", { control: "number", label: v.markup_mode === "margin" ? "Margin, %" : "Markup, %" }), node: <Field label={v.markup_mode === "margin" ? "Margin, %" : "Markup, %"}><NumberField className="input" min={0} max={v.markup_mode === "margin" ? 99 : 10000} value={v.markup_pct} onChange={(n) => { if (v.markup_mode !== "margin" || n < 100) set({ markup_pct: n }); }} label={v.markup_mode === "margin" ? "Margin percent" : "Markup percent"} /></Field> }] : []),
            { need: fieldNeed("minimum_charge", { control: "money", label: "Minimum charge" }), node: <Field label="Minimum charge"><MoneyInput live storage="amount" currency={e.currency} value={v.minimum_charge} onCommit={(n) => set({ minimum_charge: n ?? 0 })} ariaLabel="Minimum charge" /></Field> },
          ]} />
          {maySaveMarkup && v.markup_mode === "markup" && typeof v.markup_pct === "number" && <button type="button" className={secondary} disabled={usual.isPending} onClick={() => usual.mutate()}>Use this markup for new estimates</button>}
        </Section>
      </fieldset>

      <Section title="Notes">
        <Field label="Customer PO"><input className="input" value={v.customer_po ?? ""} onChange={(x) => set({ customer_po: x.target.value || null })} /></Field>
        <Field label="Notes for us"><textarea rows={3} className="input" value={v.notes ?? ""} onChange={(x) => set({ notes: x.target.value || null })} /></Field>
      </Section>
      <CustomFieldsPanel entityKind="estimates:estimate" entityId={e.id} values={loaded.metadata} onCommit={(name, value) => saveMeta.mutate({ [name]: value })} />
      <ContributedDetailPanels target="estimates:estimate" ctx={{ slug: api.slug, entityId: e.id, entityTitle: `${e.number} ${e.part_name}` }} />

      {notice && <p role="alert" className="text-sm text-ember-700 dark:text-ember-300">{notice}</p>}
      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3 dark:border-slate-700">
        {(changed || !locked) && <button type="button" disabled={busy || !changed} onClick={saveOnly} className={locked ? primary : secondary}>{save.isPending ? "Saving…" : "Save"}</button>}
        {!locked && !newer && noProfit && <p role="status" data-testid="no-markup" className="basis-full text-sm text-amber-700 dark:text-amber-300">{noProfit}</p>}
        {!locked && !newer && <button type="button" disabled={busy || missing.length > 0 || prices.length === 0} onClick={saveThenQuote} className={primary}>Quote it</button>}
        {(e.status === "quoted" || (e.status === "accepted" && !e.job)) && !newer && <button type="button" disabled={busy} onClick={() => setDialog("accept")} className={primary}>{e.status === "quoted" ? "They said yes" : "Make the job"}</button>}
        {e.status === "quoted" && !newer && <button type="button" disabled={busy} onClick={() => decline.mutate()} className={secondary}>They said no</button>}
        {(e.status === "quoted" || e.status === "declined") && !newer && <button type="button" disabled={busy} onClick={() => void leave(() => version.mutate())} className={secondary}>New version</button>}
        <button type="button" disabled={busy} onClick={() => void leave(() => copy.mutate())} className={secondary}>Copy</button>
        <span className="flex-1" />
        {!e.job && <button type="button" disabled={busy} className="px-3 py-2 text-sm text-red-700 hover:underline dark:text-red-300" onClick={async () => { if (await confirm({ title: `Delete ${e.number}?`, message: e.order_id ? "The estimate goes. Its order and quote stay in Sales." : "The estimate and its prices go.", confirmLabel: "Delete", destructive: true })) remove.mutate(); }}>Delete</button>}
      </div>
      {e.valid_until && locked && <p className="text-xs text-muted">The price is good until {day(e.valid_until)}.</p>}
      {dialog === "quote" && <QuoteDialog api={api} estimate={loaded} onClose={() => setDialog(null)} onDone={() => { setDialog(null); void refresh(); }} />}
      {dialog === "accept" && <AcceptDialog api={api} estimate={loaded} onClose={() => setDialog(null)} onDone={(jobId) => { setDialog(null); void refresh(); void qc.invalidateQueries({ queryKey: ["estimate-jobs", api.slug] }); onOpenJob(jobId); }} />}
    </div>
  );
}
