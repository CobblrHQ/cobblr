// How a calibration or check came out, for a schedule its record must be in
// date on before it is used. A plain "Done" cannot say a gauge failed.
import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import { errorSentence, FieldPack, fieldNeed, usePasteImage, useRunWithUndo, useToast } from "@cobblr/platform-web";
import { instantOnDay } from "@cobblr/platform-contract/day";
import { api, type MaintenanceSchedule } from "../../lib/api";

const input = "min-h-11 w-full rounded-md border border-line dark:border-slate-700 bg-surface dark:bg-slate-900 px-2.5 py-1.5 text-base text-content dark:text-slate-100";
const button = "inline-flex min-h-11 items-center gap-1 rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50";

export function FitNote({ fit }: { fit: MaintenanceSchedule["fit"] }) {
  if (!fit) return null;
  return fit.state === "ok"
    ? <div className="text-xs text-moss-700 dark:text-moss-300">In date: may be used</div>
    : <div className="text-xs font-medium text-ember-700 dark:text-ember-300">Not to be used. {fit.sentence}</div>;
}

export function RequiredForUse({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex min-h-11 items-center gap-2 text-sm text-content dark:text-slate-200">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-5 w-5 shrink-0" />
      <span>Not to be used unless this is in date (a gauge's calibration)</span>
    </label>
  );
}

export function RecordResult({ slug, schedule: s, onDone, onCancel }: { slug: string; schedule: MaintenanceSchedule; onDone: () => void; onCancel: () => void }) {
  const runWithUndo = useRunWithUndo();
  const toast = useToast();
  const [day, setDay] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const form = useRef<HTMLFormElement>(null);
  usePasteImage(form, { accept: "image/*,application/pdf", onFiles: (files) => setFile(files[0] ?? null) });
  const save = useMutation({
    mutationFn: async (result: "passed" | "failed") => {
      // photo-not-kept: the certificate stays in this form until the result lands; a failed save says so and keeps the form open.
      const uploaded = file ? await api.uploadFile(slug, file) : null;
      const args = {
        result,
        performed_at: (day ? instantOnDay(day) : new Date())?.toISOString(),
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        ...(uploaded ? { file_id: uploaded.id } : {}),
      };
      const said = result === "passed" ? `${s.name} passed. It may be used.` : `${s.name} failed. Not to be used until it passes.`;
      await runWithUndo(
        s.occurrence
          ? { actionId: "core-maintenance:complete", args: { entry_id: s.occurrence.id, ...args } }
          : { actionId: "core-maintenance:log", entityKind: `${s.entity_module}:${s.entity_type}`, entityId: s.entity_id, args: { name: s.name, schedule_id: s.id, ...args } },
        said,
      );
    },
    onSuccess: onDone,
    onError: (e) => toast.error(errorSentence(e, "Couldn't record it")),
  });
  return (
    <form ref={form} data-testid="service-result" className="space-y-2 rounded-lg border border-accent/50 px-3 py-2" onSubmit={(e) => e.preventDefault()}>
      <div className="text-sm font-medium text-content dark:text-slate-100">{s.name}: how did it come out?</div>
      <FieldPack
        maxCols={2}
        items={[
          { need: fieldNeed("day", { control: "date", label: "Done on (today if blank)" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">Done on (today if blank)</span><input type="date" className={input} value={day} onChange={(e) => setDay(e.target.value)} /></label> },
          { need: fieldNeed("reference", { control: "text", label: "Certificate number" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">Certificate number</span><input className={input} value={reference} maxLength={200} onChange={(e) => setReference(e.target.value)} /></label> },
          { need: fieldNeed("notes", { control: "text", label: "Notes" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">Notes</span><input className={input} value={notes} maxLength={4000} onChange={(e) => setNotes(e.target.value)} /></label> },
          { need: fieldNeed("certificate", { control: "text", label: "Certificate" }), node: <label className="block space-y-1 text-sm"><span className="block text-muted">Certificate</span><input type="file" accept="image/*,application/pdf" className="block min-h-11 w-full text-sm" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />{file && <span className="block break-all">{file.name}</span>}</label> },
        ]}
      />
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={save.isPending} onClick={() => save.mutate("passed")} className={`${button} bg-moss-600 text-white hover:bg-moss-700`}><Check size={14} aria-hidden /> Passed</button>
        <button type="button" disabled={save.isPending} onClick={() => save.mutate("failed")} className={`${button} bg-ember-600 text-white hover:bg-ember-700`}><X size={14} aria-hidden /> Failed</button>
        <button type="button" onClick={onCancel} className={`${button} text-muted hover:text-content`}>Cancel</button>
      </div>
    </form>
  );
}
