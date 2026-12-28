// Recording an inspection, one piece at a time, with a thumb.
//
// The verdict beside each check is the server's own rule (rules.ts) run while
// you type, so a reading out of limits says so before anything is saved. What is
// typed is kept on the device until it saves: forty readings are not lost to a
// phone call.

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { CreateDraftNote, errorSentence, NumberInput, RecordFormModal, SegmentedChoice, useCreateDraft, useToast } from "@cobblr/platform-web";
import { judge, judgeReading, sampleSize, type Characteristic, type Reading } from "../rules.js";
import type { Pick, PlanRow, QualityApi, SubjectView } from "./api.js";
import { Badge, button, input, limitsOf, primary, RecordPick, samplingWords, useAct } from "./shared.js";

type Answers = Record<string, { values?: string[]; value?: boolean | string }>;
const at = (piece: number, key: string) => `${piece}:${key}`;

/** What was typed, as the readings the server takes. Unanswered checks are left out. */
function readingsOf(plan: PlanRow, sample: number, answers: Answers, gauges: Record<string, Pick>): Reading[] {
  const out: Reading[] = [];
  for (let piece = 1; piece <= sample; piece++) {
    for (const c of plan.characteristics) {
      const a = answers[at(piece, c.key)];
      const g = gauges[c.key];
      const gauge = g ? { kind: g.kind, id: g.id, title: g.title } : undefined;
      if (c.type === "measure") {
        const values = (a?.values ?? []).map((v) => v.trim()).filter(Boolean).map(Number);
        if (values.length) out.push({ key: c.key, piece, values, gauge });
      } else if (a?.value !== undefined) out.push({ key: c.key, piece, value: a.value, gauge });
    }
  }
  return out;
}

function CheckInput({ c, answer, onChange }: { c: Characteristic; answer: Answers[string] | undefined; onChange: (a: Answers[string]) => void }) {
  if (c.type === "measure") {
    return (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-2">
        {Array.from({ length: c.points }, (_, i) => (
          <NumberInput
            key={i}
            step="any"
            className={input}
            aria-label={c.points > 1 ? `${c.name}, reading ${i + 1} of ${c.points}` : c.name}
            placeholder={c.points > 1 ? `${i + 1}` : (c.unit ?? "")}
            value={answer?.values?.[i] ?? ""}
            onChange={(e) => {
              const values = Array.from({ length: c.points }, (_, n) => answer?.values?.[n] ?? "");
              values[i] = e.target.value;
              onChange({ values });
            }}
          />
        ))}
      </div>
    );
  }
  if (c.type === "pass_fail") {
    return (
      <SegmentedChoice
        label={c.name}
        value={answer?.value === undefined ? null : answer.value ? "pass" : "fail"}
        onChange={(v) => onChange({ value: v === "pass" })}
        options={[{ value: "pass", label: "Pass" }, { value: "fail", label: "Fail", tone: "danger" }]}
      />
    );
  }
  return (
    <select className={input} aria-label={c.name} value={typeof answer?.value === "string" ? answer.value : ""} onChange={(e) => onChange({ value: e.target.value || undefined })}>
      <option value="">Choose</option>
      {c.choices?.map((x) => <option key={x} value={x}>{x}</option>)}
    </select>
  );
}

const EMPTY = { plan: "", lot: "", lotSize: "", notes: "", step: "", answers: "{}", gauges: "{}" };

export function InspectForm({ api, view, onClose }: { api: QualityApi; view: SubjectView; onClose: () => void }) {
  const act = useAct();
  const toast = useToast();
  const { subject, plans } = view;
  const own = plans.filter((p) => p.subject_id);
  const [planId, setPlanId] = useState(plans.length === 1 ? plans[0]!.id : own.length === 1 ? own[0]!.id : "");
  const [lot, setLot] = useState("");
  const [lotSize, setLotSize] = useState("");
  const [step, setStep] = useState("");
  const [notes, setNotes] = useState("");
  const [answers, setAnswers] = useState<Answers>({});
  const [gauges, setGauges] = useState<Record<string, Pick>>({});
  const [picking, setPicking] = useState<string | null>(null);
  const [piece, setPiece] = useState(1);
  const plan = plans.find((p) => p.id === planId) ?? null;

  const values = { plan: planId, lot, lotSize, notes, step, answers: JSON.stringify(answers), gauges: JSON.stringify(gauges) };
  const draft = useCreateDraft({
    form: `quality:inspection:${subject.id}`,
    slug: api.slug,
    token: api.getToken(),
    values,
    empty: { ...EMPTY, plan: planId },
    restore: (v) => {
      if (plans.some((p) => p.id === v.plan)) setPlanId(v.plan);
      setLot(v.lot);
      setLotSize(v.lotSize);
      setNotes(v.notes);
      setStep(v.step);
      setAnswers(JSON.parse(v.answers) as Answers);
      setGauges(JSON.parse(v.gauges) as Record<string, Pick>);
    },
  });

  const size = lotSize.trim() === "" ? null : Number(lotSize);
  const bySize = !!plan && plan.sampling.rule !== "first" && plan.sampling.rule !== "final";
  const sample = plan ? sampleSize(plan.sampling, size) : 1;
  const here = Math.min(piece, sample);
  const readings = plan ? readingsOf(plan, sample, answers, gauges) : [];
  const verdict = plan ? judge(plan.characteristics, readings, sample, plan.sampling.accept ?? 0) : null;
  const ready = !!plan && verdict?.ok === true && (!bySize || !!size);

  const save = useMutation({
    mutationFn: () => act("quality:record-inspection", subject, { plan: planId, results: readings, lot: lot.trim() || undefined, lot_size: size ?? undefined, step: step.trim() || undefined, notes: notes.trim() || undefined }),
    onSuccess: (r) => {
      draft.clear();
      if (r.data.result === "fail") toast.error(r.summary);
      else toast.success(r.summary);
      onClose();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  return (
    <RecordFormModal open onClose={onClose} title="Record an inspection" subtitle={subject.title}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (ready) save.mutate(); }}>
        <CreateDraftNote draft={draft} />
        {plans.length > 1 && (
          <label className="block text-sm text-content dark:text-mortar-100">
            Inspection plan
            <select className={input} value={planId} onChange={(e) => { setPlanId(e.target.value); setAnswers({}); setPiece(1); }}>
              <option value="">Choose a plan</option>
              {plans.map((p) => <option key={p.id} value={p.id}>{p.name}{p.step ? ` (${p.step})` : ""}</option>)}
            </select>
          </label>
        )}
        {plan && (
          <>
            <p className="text-sm text-muted">{plans.length === 1 && <span className="font-medium text-content dark:text-mortar-100">{plan.name}: </span>}Check {samplingWords(plan.sampling)}.</p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {bySize && (
                <label className="block text-sm text-content dark:text-mortar-100">
                  How many pieces are there?
                  <NumberInput className={input} step="1" min={1} value={lotSize} onChange={(e) => { setLotSize(e.target.value); setPiece(1); }} />
                </label>
              )}
              {subject.stock && (
                <label className="block text-sm text-content dark:text-mortar-100">
                  Lot or batch (optional)
                  <input className={input} value={lot} onChange={(e) => setLot(e.target.value)} />
                </label>
              )}
              {!subject.stock && !plan.step && (
                <label className="block text-sm text-content dark:text-mortar-100">
                  Step (optional)
                  <input className={input} value={step} onChange={(e) => setStep(e.target.value)} />
                </label>
              )}
            </div>

            {(!bySize || !!size) && (
              <>
                {sample > 1 && (
                  <div className="flex items-center justify-between gap-2">
                    <button type="button" className={button} disabled={here <= 1} onClick={() => setPiece(here - 1)}>Back</button>
                    <span className="text-sm font-medium text-content dark:text-mortar-100" aria-live="polite">Piece {here} of {sample}</span>
                    <button type="button" className={button} disabled={here >= sample} onClick={() => setPiece(here + 1)}>Next piece</button>
                  </div>
                )}
                <ul className="space-y-3">
                  {plan.characteristics.map((c) => {
                    const mine = readings.find((r) => r.key === c.key && r.piece === here);
                    const one = mine ? judgeReading(c, mine) : null;
                    return (
                      <li key={c.key} className="rounded-lg border border-line p-3 dark:border-slate-700">
                        <div className="mb-2 flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-medium text-content dark:text-mortar-100">{c.name}{c.required ? "" : " (optional)"}</div>
                            <div className="text-xs text-muted">{limitsOf(c)}{c.method ? `. ${c.method}` : ""}</div>
                          </div>
                          {one && "pass" in one && <Badge tone={one.pass ? "good" : "bad"}>{one.pass ? "Pass" : "Fail"}</Badge>}
                        </div>
                        <CheckInput c={c} answer={answers[at(here, c.key)]} onChange={(a) => setAnswers((all) => ({ ...all, [at(here, c.key)]: a }))} />
                        {one && "why" in one && one.why && <p className="mt-1 text-sm text-red-700 dark:text-red-400">{one.why}</p>}
                        <div className="mt-2">
                          {gauges[c.key] || picking === c.key ? (
                            <RecordPick
                              api={api}
                              what="gauge"
                              label={`Gauge for ${c.name}`}
                              value={gauges[c.key] ?? null}
                              onChange={(p) => {
                                setPicking(p ? null : c.key);
                                setGauges((g) => {
                                  const { [c.key]: _gone, ...rest } = g;
                                  return p ? { ...rest, [c.key]: p } : rest;
                                });
                              }}
                            />
                          ) : (
                            <button type="button" className="min-h-11 text-sm text-accent" onClick={() => setPicking(c.key)}>Which gauge?</button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                <label className="block text-sm text-content dark:text-mortar-100">
                  Notes (optional)
                  <textarea className={input} rows={2} maxLength={5000} value={notes} onChange={(e) => setNotes(e.target.value)} />
                </label>
              </>
            )}
            {verdict && !verdict.ok && readings.length > 0 && <p className="text-sm text-muted">{verdict.error}</p>}
            {verdict?.ok && verdict.result === "fail" && <p role="status" className="rounded bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-400">This fails. Saving puts {subject.stock && lot.trim() ? `lot ${lot.trim()} of ${subject.title}` : subject.title} on hold and opens a report.</p>}
          </>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className={button} onClick={onClose}>Cancel</button>
          <button type="submit" className={primary} disabled={!ready || save.isPending}>{save.isPending ? "Saving…" : verdict?.ok ? `Save as ${verdict.result}` : "Save"}</button>
        </div>
      </form>
    </RecordFormModal>
  );
}
