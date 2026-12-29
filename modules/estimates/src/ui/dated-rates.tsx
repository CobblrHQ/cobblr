import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { offerUndo, errorSentence, FieldPack, fieldNeed, MoneyInput, QueryError, useMoneyCurrency, useRunAction, useToast } from "@cobblr/platform-web";
import type { EstimatesApi, WorkCentreView } from "./api.js";
import { Field, money, secondary } from "./bits.js";

export function DatedRates({ api, centre, maySet, fallback }: { api: EstimatesApi; centre: WorkCentreView; maySet: boolean; fallback?: ReactNode }) {
  const currency = useMoneyCurrency();
  const qc = useQueryClient();
  const toast = useToast();
  // PRESS-ARGS: this editor supplies the centre, day and all hourly amounts.
  const run = useRunAction();
  const history = useQuery({ queryKey: ["cost-rates", api.slug, centre.name], queryFn: () => api.costRates(centre.name) });
  const [day, setDay] = useState(new Date().toLocaleDateString("en-CA"));
  const [labour, setLabour] = useState(centre.labour_rate);
  const [machine, setMachine] = useState(centre.machine_rate);
  const [setup, setSetup] = useState<number | null>(centre.setup_rate);
  const refresh = async () => {
    await Promise.all([qc.invalidateQueries({ queryKey: ["cost-rates"] }), qc.invalidateQueries({ queryKey: ["work-centres"] }), qc.invalidateQueries({ queryKey: ["estimates"] })]);
  };
  const takeBack = async (body: Parameters<typeof run>[0]) => {
    const outcome = await run(body, { undo: "is-undo" });
    await refresh();
    return outcome;
  };
  const save = useMutation({
    mutationFn: async () => {
      const r = await run({ actionId: "builds:set-cost-rate", args: { work_centre: centre.name, effective_on: day, labour_rate: labour, machine_rate: machine, setup_rate: setup } }, { undo: "shown-here" });
      const answer = r.result as { ok?: boolean; error?: string } | null;
      if (!r.ok || answer?.ok === false) throw new Error(answer?.error ?? "The rate was not saved.");
      if (!offerUndo(toast, takeBack, r, {}, "Dated rate saved.")) toast.success("Dated rate saved.");
    },
    onSuccess: refresh,
    onError: (e) => toast.error(errorSentence(e)),
  });
  if (history.isError) return <QueryError what="the dated rates" onRetry={() => void history.refetch()} />;
  if (history.isLoading) return <p className="text-sm text-muted">Loading rates…</p>;
  if (history.data?.hidden) return null;
  if (history.data?.unavailable) return fallback ?? null;
  // Newest first, so a day's first row is the one that counts; a rate replaced the same day is history, not a second rate.
  const items = history.data?.items ?? [];
  const inForce = items.filter((r, i) => items.findIndex((x) => x.effective_on === r.effective_on) === i);
  return <section className="space-y-3" aria-label="Dated rates">
    <h3 className="text-sm font-semibold">Dated rates</h3>
    <p className="text-xs text-muted">Rates are per hour in {currency}. Released jobs keep the rates of their release day. A job without a rate is not costed.</p>
    {maySet && <fieldset className="space-y-3" disabled={save.isPending}>
      <Field label="Effective from"><input className="input" type="date" value={day} onChange={(e) => setDay(e.target.value)} /></Field>
      <FieldPack maxCols={3} items={[
        { need: fieldNeed("labour_rate", { control: "money", label: "Labour an hour" }), node: <Field label="Labour an hour"><MoneyInput live storage="amount" currency={currency} value={labour} onCommit={(v) => setLabour(v ?? 0)} ariaLabel="Dated labour rate" /></Field> },
        { need: fieldNeed("machine_rate", { control: "money", label: "Machine and overhead" }), node: <Field label="Machine and overhead"><MoneyInput live storage="amount" currency={currency} value={machine} onCommit={(v) => setMachine(v ?? 0)} ariaLabel="Dated machine rate" /></Field> },
        { need: fieldNeed("setup_rate", { control: "money", label: "Setup an hour" }), node: <Field label="Setup an hour" hint="Empty: labour rate"><MoneyInput live storage="amount" currency={currency} value={setup} onCommit={setSetup} ariaLabel="Dated setup rate" /></Field> },
      ]} />
      <button type="button" className={secondary} disabled={!day || save.isPending} onClick={() => save.mutate()}>Save dated rate</button>
    </fieldset>}
    {!history.data?.items?.length && <p className="text-sm text-muted">No dated rate yet. Save a rate before releasing work here.</p>}
    <ul className="space-y-1 text-sm">{inForce.map((r) => <li key={r.id}>{r.effective_on}: labour {money(r.labour_rate, currency)}, machine and overhead {money(r.machine_rate, currency)}, setup {money(r.setup_rate ?? r.labour_rate, currency)} an hour</li>)}</ul>
  </section>;
}
