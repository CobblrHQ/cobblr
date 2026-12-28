// Writing an inspection plan: what to check, and what passes.

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CreateDraftNote, errorSentence, NumberInput, RecordFormModal, SegmentedChoice, editOf, useCreateDraft, useRecordAsOpened, useToast } from "@cobblr/platform-web";
import { Plus, Trash2 } from "lucide-react";
import type { Characteristic, Sampling } from "../rules.js";
import type { Pick, PlanInput, PlanRow, QualityApi } from "./api.js";
import { button, input, primary, RecordExtras, RecordPick } from "./shared.js";

/** One check as typed: numbers stay text until the plan saves. */
interface Draft {
  key: string;
  name: string;
  type: Characteristic["type"];
  method: string;
  required: boolean;
  unit: string;
  min: string;
  max: string;
  points: string;
  judge: "each" | "average";
  choices: string;
  accept: string;
}
const BLANK: Draft = { key: "", name: "", type: "measure", method: "", required: true, unit: "", min: "", max: "", points: "1", judge: "each", choices: "", accept: "" };

const typed = (c: Characteristic): Draft => ({
  key: c.key, name: c.name, type: c.type, method: c.method ?? "", required: c.required, unit: c.unit ?? "",
  min: c.min === undefined ? "" : String(c.min), max: c.max === undefined ? "" : String(c.max), points: String(c.points), judge: c.judge,
  choices: c.choices?.join(", ") ?? "", accept: c.accept?.join(", ") ?? "",
});

const words = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 50) || "check";

/** The checks as the server takes them. A check keeps the key it was made with,
 *  so renaming one never detaches it from its past readings. */
export function checksOf(drafts: readonly Draft[]): Characteristic[] {
  const used = new Set(drafts.map((d) => d.key).filter(Boolean));
  return drafts.filter((d) => d.name.trim()).map((d) => {
    let key = d.key;
    if (!key) {
      const base = slug(d.name);
      key = base;
      for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
      used.add(key);
    }
    const measure = d.type === "measure";
    return {
      key,
      name: d.name.trim(),
      type: d.type,
      method: d.method.trim() || undefined,
      required: d.required,
      points: measure ? Math.max(1, Math.round(Number(d.points) || 1)) : 1,
      judge: measure ? d.judge : "each",
      ...(measure ? { unit: d.unit.trim() || undefined, min: d.min.trim() === "" ? undefined : Number(d.min), max: d.max.trim() === "" ? undefined : Number(d.max) } : {}),
      ...(d.type === "choice" ? { choices: words(d.choices), accept: words(d.accept) } : {}),
    };
  });
}

const RULES: { value: Sampling["rule"]; label: string }[] = [
  { value: "first", label: "The first piece" },
  { value: "final", label: "The last piece" },
  { value: "every", label: "One in every so many" },
  { value: "all", label: "Every piece" },
  { value: "table", label: "A sample by lot size (Z1.4 level II)" },
];

export function PlanForm({ api, plan: shown, onClose }: { api: QualityApi; plan?: PlanRow; onClose: () => void }) {
  const plan = useRecordAsOpened(shown);
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(plan?.name ?? "");
  const [step, setStep] = useState(plan?.step ?? "");
  const [subject, setSubject] = useState<Pick | null>(plan?.subject_id ? { kind: plan.subject_kind!, id: plan.subject_id, title: plan.subject_title ?? "", subtitle: null } : null);
  const [rule, setRule] = useState<Sampling["rule"]>(plan?.sampling.rule ?? "first");
  const [every, setEvery] = useState(String(plan?.sampling.every ?? 10));
  const [accept, setAccept] = useState(String(plan?.sampling.accept ?? 0));
  const [active, setActive] = useState(plan?.active ?? true);
  const [checks, setChecks] = useState<Draft[]>(plan ? plan.characteristics.map(typed) : [{ ...BLANK }]);
  const change = (i: number, p: Partial<Draft>) => setChecks((all) => all.map((c, n) => (n === i ? { ...c, ...p } : c)));

  const draft = useCreateDraft({
    form: "quality:new-plan",
    slug: api.slug,
    token: api.getToken(),
    open: !plan,
    values: { name, step, rule, every, accept, subject: JSON.stringify(subject), checks: JSON.stringify(checks) },
    empty: { name: "", step: "", rule: "first" as Sampling["rule"], every: "10", accept: "0", subject: "null", checks: JSON.stringify([BLANK]) },
    restore: (v) => {
      setName(v.name);
      setStep(v.step);
      setRule(v.rule);
      setEvery(v.every);
      setAccept(v.accept);
      setSubject(JSON.parse(v.subject) as Pick | null);
      setChecks(JSON.parse(v.checks) as Draft[]);
    },
  });

  const save = useMutation({
    mutationFn: () => {
      const body: PlanInput = {
        name: name.trim(),
        step: step.trim() || null,
        subject_kind: subject?.kind ?? null,
        subject_id: subject?.id ?? null,
        active,
        sampling: { rule, ...(rule === "every" ? { every: Number(every) } : {}), ...(Number(accept) > 0 && rule !== "first" && rule !== "final" ? { accept: Number(accept) } : {}) },
        characteristics: checksOf(checks),
      };
      return plan ? api.updatePlan(plan.id, editOf(plan, body)) : api.createPlan(body);
    },
    onSuccess: () => {
      draft.clear();
      toast.success(plan ? "Plan saved" : "Plan created");
      void qc.invalidateQueries({ queryKey: ["quality", api.slug] });
      onClose();
    },
    onError: (e) => toast.error(errorSentence(e)),
  });

  const label = "block text-sm text-content dark:text-mortar-100";
  return (
    <RecordFormModal open onClose={onClose} title={plan ? "Edit inspection plan" : "New inspection plan"}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        {!plan && <CreateDraftNote draft={draft} />}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={label}>Name<input required className={input} maxLength={200} value={name} onChange={(e) => setName(e.target.value)} placeholder="Coating final check" /></label>
          <label className={label}>Step (optional)<input className={input} maxLength={200} value={step} onChange={(e) => setStep(e.target.value)} placeholder="Cure" /></label>
        </div>
        <div className={label}>
          For one item or job (leave empty for any)
          <RecordPick api={api} what="subject" label="Which item or job" value={subject} onChange={setSubject} />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className={label}>
            How many to check
            <select className={input} value={rule} onChange={(e) => setRule(e.target.value as Sampling["rule"])}>{RULES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}</select>
          </label>
          {rule === "every" && <label className={label}>One in every<NumberInput className={input} step="1" min={1} value={every} onChange={(e) => setEvery(e.target.value)} /></label>}
          {rule !== "first" && rule !== "final" && <label className={label}>Bad pieces allowed<NumberInput className={input} step="1" min={0} value={accept} onChange={(e) => setAccept(e.target.value)} /></label>}
        </div>

        <h3 className="font-display text-sm font-bold text-content dark:text-mortar-100">What to check</h3>
        <ul className="space-y-3">
          {checks.map((c, i) => (
            <li key={i} className="space-y-3 rounded-lg border border-line p-3 dark:border-slate-700">
              <div className="flex items-end gap-2">
                <label className={`${label} min-w-0 flex-1`}>Check<input className={input} maxLength={120} value={c.name} onChange={(e) => change(i, { name: e.target.value })} placeholder="Film thickness" /></label>
                {checks.length > 1 && <button type="button" className={button} aria-label={`Remove ${c.name || `check ${i + 1}`}`} title="Remove this check" onClick={() => setChecks((all) => all.filter((_, n) => n !== i))}><Trash2 size={15} /></button>}
              </div>
              <SegmentedChoice label="Kind of check" value={c.type} onChange={(type) => change(i, { type })} options={[{ value: "measure", label: "Measured" }, { value: "pass_fail", label: "Pass or fail" }, { value: "choice", label: "A choice" }]} />
              {c.type === "measure" && (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <label className={label}>Lowest<NumberInput step="any" className={input} value={c.min} onChange={(e) => change(i, { min: e.target.value })} /></label>
                  <label className={label}>Highest<NumberInput step="any" className={input} value={c.max} onChange={(e) => change(i, { max: e.target.value })} /></label>
                  <label className={label}>Unit<input className={input} maxLength={20} value={c.unit} onChange={(e) => change(i, { unit: e.target.value })} placeholder="mils" /></label>
                  <label className={label}>Readings per piece<NumberInput step="1" min={1} max={100} className={input} value={c.points} onChange={(e) => change(i, { points: e.target.value })} /></label>
                </div>
              )}
              {c.type === "measure" && Number(c.points) > 1 && <SegmentedChoice label="Judged on" value={c.judge} onChange={(judge) => change(i, { judge })} options={[{ value: "each", label: "Every reading" }, { value: "average", label: "Their average" }]} />}
              {c.type === "choice" && (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className={label}>Choices, with commas between<input className={input} value={c.choices} onChange={(e) => change(i, { choices: e.target.value })} placeholder="5B, 4B, 3B, 2B" /></label>
                  <label className={label}>Which of them pass<input className={input} value={c.accept} onChange={(e) => change(i, { accept: e.target.value })} placeholder="5B, 4B" /></label>
                </div>
              )}
              <label className={label}>How (optional)<input className={input} maxLength={500} value={c.method} onChange={(e) => change(i, { method: e.target.value })} placeholder="Cross-hatch tape test" /></label>
              <label className="flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-100"><input type="checkbox" className="h-5 w-5" checked={c.required} onChange={(e) => change(i, { required: e.target.checked })} />Must be answered</label>
            </li>
          ))}
        </ul>
        <button type="button" className={button} onClick={() => setChecks((all) => [...all, { ...BLANK }])}><Plus size={15} /> Add a check</button>
        {plan && <label className="flex min-h-11 items-center gap-2 text-sm text-content dark:text-mortar-100"><input type="checkbox" className="h-5 w-5" checked={active} onChange={(e) => setActive(e.target.checked)} />In use</label>}
        <div className="flex justify-end gap-2">
          <button type="button" className={button} onClick={onClose}>Cancel</button>
          <button type="submit" className={primary} disabled={!name.trim() || save.isPending}>{plan ? "Save" : "Create plan"}</button>
        </div>
      </form>
      {shown && <RecordExtras api={api} kind="quality:plan" id={shown.id} title={shown.name} values={shown.metadata ?? {}} save={(edit) => api.updatePlan(shown.id, edit)} />}
    </RecordFormModal>
  );
}
