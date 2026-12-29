import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useFieldDraft, movedUnderSentence, errorSentence, MoneyInput, QueryError, useMoneyCurrency, useCan, useRunAction, useToast } from "@cobblr/platform-web";
import { formatStoredMoney } from "@cobblr/platform-contract/money";
import type { BuildsApi } from "../api.js";
import { CARD, Field, SECONDARY } from "./parts.js";

export function JobCost({ api, id, slug }: { api: BuildsApi; id: string; slug: string }) {
  const qc = useQueryClient();
  const cost = useQuery({ queryKey: ["builds-job-cost", slug, id], queryFn: () => api.jobCost(id), refetchInterval: 20_000 });
  const currency = useMoneyCurrency();
  if (cost.isError) return <QueryError what="this job's cost" onRetry={() => void cost.refetch()} />;
  if (cost.isLoading) return <p className="text-sm text-muted">Loading cost…</p>;
  const state = cost.data;
  if (!state || state.hidden) return null;
  const show = (value: number | null) => value === null ? "Not costed" : formatStoredMoney(value, "amount", { currency });
  const amounts = state.costs;
  const total = amounts.labour === null || amounts.burden === null ? null : amounts.material + amounts.labour + amounts.burden + amounts.outside;
  return <section className={`${CARD} space-y-3`} aria-label="Job cost">
    <h2 className="text-sm font-semibold">Job cost</h2>
    <dl className="space-y-1 text-sm">{([ ["Material", amounts.material], ["Labour", amounts.labour], ["Machine and overhead", amounts.burden], ["Outside work", amounts.outside], ["Scrap included above", amounts.scrapped], ["Total", total] ] as const).map(([label, value]) => <div className="flex justify-between gap-3" key={label}><dt>{label}</dt><dd>{show(value)}</dd></div>)}</dl>
    {!!state.not_costed.length && <p role="status" className="text-sm text-muted">Not costed: {state.not_costed.join(", ")}. These operations had no rate when the job was released.</p>}
    <p className="text-xs text-muted">Rates of {state.on}. {state.status === "open" ? "Work in process" : state.status === "cancelled" ? "Cancelled work is scrap" : "Closed job"}. Scrap is part of the cost above.</p>
    <OutsideCost id={id} value={amounts.outside} refresh={() => void qc.invalidateQueries({ queryKey: ["builds-job-cost"] })} />
  </section>;
}

function OutsideCost({ id, value, refresh }: { id: string; value: number; refresh: () => void }) {
  const field = useFieldDraft(String(value));
  const cost = Number(field.draft);
  const maySet = useCan("builds:set-job-outside-cost");
  const currency = useMoneyCurrency();
  const toast = useToast();
  // PRESS-ARGS: the job and the total come from this cost editor.
  const run = useRunAction();
  const save = useMutation({ mutationFn: async () => {
    if (!field.mayWrite()) throw new Error("The outside cost changed while you were typing. Review it and save again.");
    const r = await run({ actionId: "builds:set-job-outside-cost", entityKind: "builds:job", entityId: id, args: { cost, expected: value } });
    const answer = r.result as { ok?: boolean; error?: string } | null;
    if (!r.ok || answer?.ok === false) throw new Error(answer?.error ?? "Outside cost was not saved.");
  }, onSuccess: () => { field.committed(String(cost)); refresh(); }, onError: (e) => toast.error(errorSentence(e)) });
  if (!maySet) return null;
  return <fieldset disabled={save.isPending} className="space-y-2"><Field label="Outside work total"><MoneyInput live storage="amount" currency={currency} value={cost} onCommit={(v) => field.setDraft(String(v ?? 0))} ariaLabel="Outside work total" /></Field><button type="button" className={SECONDARY} disabled={!field.dirty || save.isPending} onClick={() => save.mutate()}>Save outside cost</button>{field.movedTo !== null && <p role="status">{movedUnderSentence(field.movedTo)}</p>}</fieldset>;
}
